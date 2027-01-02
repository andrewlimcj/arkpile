#!/usr/bin/env node
/* ArkPile GOLDEN regression tests — the never-again suite.
   Fast, local, deterministic: serves the local bundle + assets,
   headless Chromium, embedded fixtures, no production data, no
   network. deploy.py runs this as a gate and refuses to deploy
   on failure (--skip-gate exists for emergencies only).

   Golden cases (each is a bug Andrew hit on his phone):
   G1 HEIC decode: bundled libheif decodes a real HEIC to canvas.
   G2 HEIC enrolment, dying picker handle: bytes materialized at
      selection, so enrolment still decodes + reaches the picker
      after the handle dies (30 Dec: 8/26 enrolled, 17 HEIF +
      1 JPG skipped "couldn't decode" with unreadable heads).
   G3 Enrolment picker geometry: chosen face box rect identical
      idle / mid-animation / settled (ui-pop scale overrode the
      centring translate and the box jerked off the face).
   G4 Tag face-box geometry: selected box rect identical through
      its animation; label settles without moving the box.
   G5 Enrolment beacons: enrol-materialized/start/skip-or-done
      fire so a future failure is traceable, never silent.
   G6 Labelled test activity survives ref sync: syncRefs reuses
      the test id (enrollment2 sync ran under face- and the
      recent-test timeline ended at enrol-done).
   G7 Ref sync upload bounded lanes: 4 in flight max, parallel
      wall-time (enrollment3: 20 crops sequential = 37s).
   G8 Enrolment selection feedback is immediate: spinner +
      "Preparing … 0 of N" same tick, counts advance while
      materializing (30 Dec: ~10s silent after selecting).
   G9 Trace poll noise suppressed: routine sync/backfill/heartbeat
      repeats under a labelled test emit once + one summary;
      meaningful changes and errors always pass (enrollment4:
      168-row timeline, mostly 30s-poll repeats).
   G10 Add waves, large batch, dying handles: 100 files processed
      wave by wave (materialize -> hash -> preview -> queue-persist
      -> release), never more than one wave of in-memory copies
      alive, each picker handle read exactly once (upload1:
      100 added, upload stuck, later handles/memory at risk).
   G11 Persist-first Add stream: ALL picker Files put directly
      into IDB (no JS materialize read) before any hash/preview;
      waves read
      IDB blobs, finalize temp->hash queue (known items included
      until server confirms — known-but-missing requeue), multipart
      create/complete stall-guarded (upload2: stuck 47/48).
   G12 Batch hero state: uploading/stranded copy, green tick only
      when shared ("Batch added" tick while stuck was misleading).
   G13 Pile gate: piles count processed+shared only; fresh batch
      is preparing, not 100 Needs before upload/face processing.
   G14 Clear this device enabled with 0 shared/promoted: catalog,
      batch, queue/stranded and stored previews/videos clear even
      when the in-memory LRU is empty (Andrew 30 Dec screenshot:
      0 shared, 49 on phone, 51 previews, 7 video copies, all
      Clear buttons greyed out).
   G15 Picker expiry vs gentle persist: provider puts expire
      1400ms after selection; 3 direct-File IDB lanes save all 100
      before expiry, refused files excluded from catalog/piles,
      orphan temp matching deterministic by entry index, count
      invariant selected=persisted+refused+cancelled and
      shared+queued+stranded=unique+refused.
   G18 Face auto-enable after wipe + preview-url chunking:
      unset fps_face_enabled + enrolment refs auto-enables (explicit
      off respected), blocked reason beaconed, hero explains,
      previews/urls chunked at 50 (500-hash IN 500ed).
   G17 Restore guard + chunked check + deduped jobs (upload5):
      restore deferred during Add (pendingAdd temps untouched),
      items/check chunked at 50 hashes, one upload job per hash.
   G21 D1 diag diet: routine diag dropped outside labelled tests,
      beacons batched/coalesced, ts/stage indexes dropped.
   G20 Checks semantics + preparing progress + stale pill: unique
      items (100 photos showed 121 checks), progress bar/stage/ETA/
      thumbs + persistent 4-step panel, Checking-100 pill cleared,
      count animation transform-free with reserved width.
   G19 Face due full universe + upload guards + preview release:
      gated preparing items count as face-due (100 shared / 100
      preparing, piles empty), handleLocalOnly/restore defer
      during upload, preview attach lanes drain after face
      release, backfill triggers merge single-flight.
   G16 Google Photos provider (upload4: 22 saved, 78 failed under
      8-lane arrayBuffer materialize; copy claimed saving 100/100
      and "78 skipped … All clear"): direct File->IDB in 3 lanes,
      transient failures retry sequentially with backoff, beacons
      carry entry index, copy distinguishes saved / waiting to
      retry / couldn't be saved.
   G23 Test inheritance + preview retry + faceChecked sync +
      safe speed (upload6): child activities inherit the labelled
      test, preview no-blob requeues, faceChecked counts all video
      frames, pushes flush at face-run end, video frames bounded.
   G25 Push dedupe + no tainted canvas + lean Promote +
      keeper is not favourite (pile1: 110 pushes/20 items,
      texSubImage2D taint, Promote wall of text, keeper
      auto-favourited).
   G27 Increment2 sync: conditional field merge (fav+caption both
      survive, same-field conflict reported, people removal not
      resurrected), change_seq delta cursor + snapshot, checkpoint
      after IDB commit, Memories migration/tombstone/outbox.
   G29 Favourite tile refresh: unfavouriting in the viewer removes
      the Library/Search/Memory tile star immediately, no reload
      (31 Dec: star stayed until refresh; Library signature ignored
      favourite state and viewer never re-rendered Search). Keeper
      flag untouched by favourite toggles.
   G31 upload8 TDZ + partial persist: batch-state variable must
      not shadow app-global state (Add aborted after wave 1,
      0/100 shown, 42 refused); direct-put InvalidBlob falls back
      to one sequential materialize read before refusing.
   G30 Learned-ref sync: human-tag learning auto-syncs once its
      crop exists, sync repairs crops via exact catalog learnedId
      (filename-suffix fallback fixed), counts split enrolled vs
      learned, device-only copy is honest/non-blocking (31 Dec:
      27 local = 22 enrolled + 5 learned, 10 learned refs
      uploaded only on manual sync, 1 crop-less learned ref).
   G32 upload9 partial batch: 46/100 persisted, 54 refused;
      Finding faces must not stick at the upload-time checked
      count while auto-tagging rises, phase leaves "Adding" for
      stranded once shared+refused=selected, face denominators
      are added (46) not selected (100); persist attempts run
      reverse-order (head-of-selection failures were attempted
      first in upload9) and final-round materialize failures are
      beaconed honestly (was silent). Persist code itself was
      byte-identical v1.46.20->v1.46.30; only v31 added the
      final-round materialize.
   G34 upload11 picker cliff + guided re-selection: reverse
      order saved only tail 31/100, retries/materialize recovered
      0; forward order restored (v1.46.13/20 exact), refused
      metadata remembered so re-selecting the same photos keeps
      only missing ones and merges batch totals; beacon flush
      chunks at 25 (server slices 50, tail rows were lost).
   G33 upload10 live stranded surface: 98/100 shared, 2 refused,
      face-checking still running — surface must pulse/animate,
      upload stage ticks (98/98 added), stage bars visible,
      heartbeat says Working not Waiting (31 Dec screenshot:
      static ellipsis everywhere, "confused if it's stuck").
   G35 Whole-app alignment audit: nested disclosure inside a card
      shares the card text edge (Promote How-it-works double-inset,
      body flush to box edge), [hidden] beats component display
      (duplicate People card), shared Promote states counts once
      (summary/stats/ready-0 duplicates hidden), Show-original
      never covers the re-add panel.
   G37 Face push outbox (1 Jan added video): detection found 4
      faces but self-conflict kept server faceBoxes=[] and the
      un-acked push died on reload, so local unchecked=0 while
      server faceChecked=false with nothing to resolve in Tag.
      Durable outbox + replay, merge never overwrites outbox
      hashes, conflict adopts only conflicted fields, worker
      unions faceBoxes, manual check materialises unchecked
      catalog rows and re-detects unchecked videos.
   G39 Server-unchecked materialise + cache marker (1 Jan 22:05:
      chip v1.46.38 but Check faces again targets=0 / "add photos
      first" with 101 shared, server unchecked=4 — Worker cached
      pre-push index under new version key; merge-skip could also
      strand hashes). Forced materialise by hash, source-build
      marker gates cache, truthful copy, phone-only ref note lean.
   G40 Lean phone-only ref + box dedupe (1 Jan 22:18: card fixed in
      G39 but face-sync banner still said works-only/crop-gone after
      Andrew's successful check). Card + banner use stays-on-phone.
   G41 Remove phone-only learned ref (1 Jan 22:27): Andrew asked to
      remove a crop-less learned descriptor from his phone.
      Dashed tile + note Remove, tap-again confirm, local-only
      31->30 persisted, no server delete, tombstone stops sync
      resurrection/adoption and exact-descriptor relearning.
   G42 Video face-retry (2 Jan iPhone): batch shared 2/2,
      Finding faces stuck 1/2 — first video extraction failed,
      failure cached, queue retries replayed cache in ~20ms.
      Cached failures clear before due retry; extraction keeps
      video in DOM (iOS seek stall), captures decoded frame on
      seek timeout, falls back local<->stream, beacons result.
   G43 iOS Home Screen refresh (2 Jan): standalone app resumes
      suspended page, no browser refresh, the phone could not load
      v1.46.43. Shared-pill Refresh app + foreground/pageshow/
      focus update check; auto-reload only when idle, once per
      build; clears Cache Storage/SW only, never local data.
   G46 Animation polish (approved mock): 11 proposals presentation
      only, counts instant, keeper != favourite, reduced motion.
   G24 One progress surface + slim sticky header + bottom
      clearance (upload7 video): six mock states, truthful
      denominators, checks waiting, no pill/toast/thumbnails,
      tagline collapses, no stacked empty bottom padding. */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLE_DIR = join(homedir(), "workspace/github-pages/arkpile");
const results = [];
function record(name, ok, evidence = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  GOLDEN ${name}${evidence ? " — " + evidence : ""}`);
}
async function test(name, fn) {
  try { record(name, true, await fn()); }
  catch (e) { record(name, false, e.message); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

/* 640x480 HEIC (ftyp heic/mif1/miaf), embedded so the gate never
   depends on the network or a fixture file surviving. */
const HEIC_B64 = `AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAUNtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAA
AA5waXRtAAAAAAABAAAAImlsb2MAAAAAREAAAQABAAAAAAFnAAEAAAAAAAASYwAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEA
AGh2YzEAAAAAw2lwcnAAAAClaXBjbwAAAHlodmNDAQNwAAAAAAAAAAAAWvAA/P34+AAADwMgAAEAGEABDAH//wNwAAADAJAAAAMA
AAMAWroCQCEAAQAsQgEBA3AAAAMAkAAAAwAAAwBaoAUCAeFlupJKa5uBAQMCAAADAAIAAAMAAhAiAAEAB0QBwXKwIkAAAAAUaXNw
ZQAAAAAAAAKAAAAB4AAAABBwaXhpAAAAAAMICAgAAAAWaXBtYQAAAAAAAAABAAEDgQKDAAASa21kYXQAABJfKAGvCeDHeNonjmSP
GuadgdaNg4mKn/ypBUg0KqIV20mOcPRVK4NLmlMl+6pD4VzoznZwRylWBpaYJWnYEZzqHmYCGoIMbTZ6O8wIpLbia3RJZeuUPUgS
dYQY6QktR+xwl5QyVuPvmwiZJxUko/tzCio5HBBlUNhNIlX8/HOpbhh3TCdjtVbFcL9q0KZuT+3qaAF6ERUmW2kCdTGWL0a0yn/B
zST+QsQjsZ2mwBvM4i28LzvrffWaYpMc2aFqm/GvtgZF2AnJ10iaZf7w/e1Dggg4hg9NzI2U4funfayhLvVz5sFJZBUdbo1FtK7X
OSZC+QiS/MMCXpAaTpf9EVymS7OST/N9VKDc0yFRLAH2yxC1EH76PWxA1OJUr5/oTcGILdI7c5KXrwbVZnq7bZ0v7hxILlWJOmy3
QCilSDuYL5nzhvCu63oAHT+u/QdqcEPcyjeuGrlsepMNl4fhn8nWojUe8IC0JPTmfsbmMKUATS37bovXKWXFqLylQRoFlcRLrjSh
+IJ7c+DIPDfE2IQWL4BALcevNSfMpJC57Dlwwo1lc7HfHnRViS7wU10wlEeaJHFJa6rcj7STkI/nYeecoKA1iIgbJFwZ/B3lwCoP
hpZuGwKijkyH8s6hkc/MnNM+TPk+DNIL2H8G+mnaqaDJNPBynGhUTXAQA0k/3yiobB+kIIDDmXDnWAKN+jzhIrC7/Ag1m10KuPXi
DBkiQMyvsucMzhyDBmCzjwKYRYA7GIrZVwBtHMrfsjQEPHivM7w85O92oOWxT01oqAa9V+0hQtf/gNXU45x9Gw3Lbme1sViWLIhe
gLDld2LEJvkrqQRp+czy0EvkeJ8B9pV0Erz02osvNxCyaaZ7FRfyFd3ZBDaypAX+eDfuZo1syLfTsXtA3NtYcrCZl/qKTou/stiq
7DxD4wf03+oCtxrp1ybGe9MmL9ZaA6NVQ8nh6+dpl5yUsmotGMx+hBYnQ8QcX5OseKUWHNb7bRVHQX8HwHHUflLELNomGJNeNoFU
iykpcY+CMW/OjNjb1HVaWkYf510LlfDFt8uHL//gSBcB2wc4wiJv9j85SYyD+cm9mxhGoKcyWcNPjLNXrQs0JoFfXCBNu0SqrT90
MRPbFwsa05fszUVPEI0qH6LsZvm+FUQUfCgmoJrLYEDfd5kUJA7/FmXo+P34ljXPOIyUTj/8kxuIaagfLEA6jBocG8j2uap5AM+G
th/QvMayryjtVMdcdbQmAuzSj0F4dux6Ke55qdHq3bMaQuyHJgxW+dt2w9yFZbokRJOuJYCOrNQNP142gtGqIsqUl1+7Lr7khbBJ
utvK51YUOVvFIRVGG7WKdhThSOXQCYbHgnyR80ikZ5uoOdo1EPV7Gyawv178bs/SqGx43yVG+542s6RS17URCFu2ei/b72W7JiXv
+cWFJHvuCFRNUQZlT4ZhKWp/tWKdNWbCFAK1h/mqH6NDa6FgKYTvoUUvTLpXrWy2iKe3wpTBNLD93pw5RCVVk7Y6RNr9cG66mMjg
c9JrqnHETrOQQObhzl9qmlXvz7RtwgBK2eO5+Au7GytfP4Uc/jnLVA2nGjEBl3w6liGmARQg2hQiuLaE266fXy/KAwW/98ry7fwn
7Uoo+yzQAFjL7tG15up2xRjspMX+P8vx/wDhGdbBl96wuw4YI+uYa2IOhSGxmnMe417cbLqeyryxLtX7m/xAPDQ9iZ7bBE7M57Sc
pFHvf3D4RIupIOXN6YWOAFZQGG0jlvKLl5jQQIN2drgegCe74cK45imtdgHtVn9qTjO1ucEdTU7mYPOIC8gpxqCltWkS9Eq5xQJw
hdiIiHxYO1XGzqnh7pQV+IO1TIDewDj+ExkR2YxBw/GfISwYBJZbGGoufU353INYwvqSbWkbzuESNfpVeR9CSDZExXeT5HXmmBXL
wWgc0k4G6hkElBbOoN0dZQcBdkp3vbAff/pUzaPAAUYjSqNGfct46V50ETEumDWr3kKaVfZMa8H1pqtDxIjqHph99ilzn50JVzIW
3v3kOKlIpAKNI6U3LQvH3ipQ+b/IM3DbNxX3PiO4P5om4Qbkvu8Yo4p5P703EI9hFEcEt7P4PFJY+LXvmYqKUdogP8EB555q+G8J
rPtzLVXpSgi90YSHQEqtKCzArJJe2na1ppHVHHhMZAa3qJQj6cfZwn+N/A/wKEiGxJTczV0y2LCv9vUEN4oYAACBzogQdhrqUgRk
x4etEeRDa6jy8l9ImlotNwDDBm5KkCOedURWAH/UaZUHwslRrxwn7f1QYkGchjlGBnTiGTH83CNC06Q+c2oCPlx9nCf438D/ApMX
noRXvwOK7oqKb7E15fvzziGTZ83EHH0KsxEErsHlMmDuB6NczPMgypLlmvoxYSWn7LZMRiJOUzrCjQAwz5u5vVSH5rRBDCsDxaTt
kZdQkNsf0RJoiqioD9c3Jz9z4w/8D/af12J17+ZodHHxS6byINhDCniY/wRsZC7eWYcI6ddxOpH9Pyfrnx9ksB3wYyaIx5Vdh94+
zhP8b+B/gUrF5MNy7eWYcI6pBPWJUfT5IaBX6OobvgxkzjefS0j3NXw3hNZ9uZao2gU8mPz2ZCYgPO+32aX2IntawHYcOH4GvTRM
GdFQAb5MYD5fbPWGpKt8p7AyC2G6hVbVK30jCBzcTw9RAAIiRc5YjwTwl/uzNx3XoOJBgd+VlfiNH0GA30BcYOX9PvrLTXPnGgyq
ITSU7gze/+Ps4T/G/gf4FKHhysPYDXbUOpt3+t1sD2Ob7Hgw84dKn7KmznmgDMMkGwu7jXNBEPnlnyI/AxTiLquS/AoXR80qrKnO
yOXgACwmekdZlaLGWBZB/e7Vq/yVbt2a9ONvhzRJbA26Z+5+sGv1K+Y3kEhVoFMa4nOCMbpouUTRyt6oOR/I3Ne+CkiAqXjsbrtO
8Ti8nKb1Jtufw0p1gOECODEBDVCC5X/8fR4dU7abRyaf/ufPdoIyB6uQvyv/wWtpvOqwDFPP/8Wvuc0ggPJ/2IwV3Vlbx2AXYIlP
+7X/hQnnJ8grP/YiBtqDjHPuZyM/8VUsyEcBQImZ/7xxDFSr5o8WQaZPZGMmAKDJcAAAUuWnigEGiK0nSj8f3OF5EJOmJzzp4HWR
xaBEWOtX6Xl61TVSLLyhE6L+W5JDjAIproJd1whnbfRoXH5gAt9h/5gOnEjLdoD6pn/VhtpYAex9p0yAX/iydgPKUpYbuy/6MrD/
3scOiximpYIi0VECUa4al/3+vKtyDHdVLZ/71VScE6G7U3EgD/mGpd88yG5hAn/lTCO8MLylHam/ixMUyDiLJRuqABfvf8oF9uvq
u0sXy++O/mCnIPtmvX1yNhJlGHZ8fCdiaKutXqm8xN038fciB4fA230DpcDxPLW2BEeh/QBORFtTSkxZvXfeZP8F+v/XwFPOpmin
eMS3eMHqYRlJTZSx76D6sMjQXwmMsFY8dTiFwQT94Nz+ZWuVFtz4Aj2ICVbATaLLzU8er+gp3Ax8j7mwnboZAcg2zjhQfgiJlluP
0jau4QlOgiM57Z39xtuRFe8R9V/u16P/aUqTFe+WSvdguDpB7bTze98QL98STWnbRZIw+ch/tN6pvaQEp9rB52dSP6sBRAzIRQ0m
Exf31Vc6nXBcF4NkyoRYDUYZS1NN9N4tgnv0++kAS+fSXmBaArDjjJiYittkTgBz2ZMk38yezCPBoxUVzPBfZs7KajpfCYyKMcux
YPx6erSeWFyhin5gSn0vdZqTfB//qpJpirrFvfZtBKakyAuDhyMcyWJxQzGZf2vTGxVrd935Xek/R2jTjbQe4bco7rbWdvaYDkOY
lDQwraLJcR2cjwAHC/zOpdZ3wSCxKAALvUNareGbXTciouvl+i3Ab5P9v9BH6DT8ES7dyqY8j3PGSV5Y4plcDH9+BYlvskYjo5kJ
8S5zXnLqFA6F3T/2IRuPIslkHmm3376ZCyGE13Mfq691ZR6UeOyM4PWu060FAA3UXkj0fr+r8DtjMIw02A8v5JufDzbXW2lqgbsV
AWSS6mzdJUiAHLr1x1JfGTuZ7zdSzkRhJPbQEo6wgn7wbn8ytcqKZ3JE+hIxNSP6EsYVc/seIU4yd3EOh2KeMKjnHJFibX4+zhP8
b+B/gWT+jk5Z+Bl722yCwEfaAipHFlnWz2/AsnZnnErkgeqEI4rl3poSZYMPZ+Yv2WGal8VS5dxOAaIRVQUg2fQKBPIzyIjdJzal
9kiVVd753hVFdc4AJoIR+JR6E6+3InA2eOCihFG93IJ8IUzzUcR4KaHM+UoHscTf11lZu0gYJeAiOn3LbSOeIa4L0eiMDG4v/uBC
aB6BPqUzkoWOAJoQMQaA3ffVZz4cvemJjXLG9xUELfaVk4F/02bU0LlJHMIPf+LaC7KWf+KMeTJUSduL8GM7gjgWuf64TVUUt/wX
m283dobuHmtHmbQ1Of6EP6uA+lVCyNKblfxib2vdey3vWypC/Ia3WmmJgge2t3ZrrZRona8JIzxiHpiCSGiQM4FrybguY+LHM8p4
5xFRJLQne8Zf7iQDM/AIr9dIMGNrz06eRRUWdEH5WIXAZyNv6uh2U3hvcZIPa3Nt1ci56Pzj03hHCxhr3mAtFb9yY2LNBaN15nz7
34zn8n9u/+k3ef/5a/27haLf2jU55YfwgHfQROJZX6ADFLhF199VfXzc4uC4SlS+pd/MZ/nzvLAqA//JcFToZshSIFx2SM/0b6J3
vbZpzRMANFmfiHHJ2i3SEXEyiw7rZqBWsyT5x87qIWr4SSxmURjiNGQ7G9xXg68a3Ih3//7xiKGBOQl8v5Dk33BzGjTZ6jZGCZ8I
h0aBKYpoR82AKj07Tzuj4rr8kiFmBph86EMTJN/XfBqpKhgKd8bW7B6y4GbHi96FXpeutJ6wNBl/25t5j1UUN4yXsFuTuA1jZZIa
r6tsQRJ4eogAERIucsSNcbpCGgV7HznzyX/GgMfB/czw3ojdylpEME1hDaqO1Lwah4muDcf7DtW82kZMHcD0a5meZE+E9KzREc1n
XefldoB8FJ7MYOX4vzNUPix5+d5fCEuWcRCIf86bs7HOgvx5heNyD/rFSEa5MNDKNIkzeMbL1DvQAEq5t9yI4njgOc7y+wWBj2WU
kdnuxe7Jd/TsZ/8LU5Ztoxnua6X9K4HhF7bF7VkK1llpsGyOhPhOudWxrsPuJt32RWe04TmbuQY4w4VdoU9vZYjAlVk2GSo1QPS6
cIVU/OIsJxkuUCVjgNEvQwnOVUzGZf2vTGxVrgOuNL9xZJv5k9lW1Z8ZxzJjUvxqcecCOJFk4BfJ+utBeC0DmknA3UMbC1IfqijP
tJUWwdEVKt1kwAACATuPsq7MkwON8VdV9OjZheXHNc/1FzvgcYifwV8gJEXj+WJPqJH8i70wJ16fqx+Ca4b/lAJn4XFNxZGLyItT
JJ3w1ei4xq6NZhgb9Uf/jq1RZN2dujhsJ26DtUGu/qfenq0nlhcoYp+YwQ+4rf2xlx0iF/rzuo/2Ar7JxSecnDu8OH51tBbHe+Ql
gwCSy2MNQWbzBjeZDOnzgi1PoyikoSUHWAIbgAR6yldIU/F2/1ghoVr+0JVZbDp50Kltdotw2vSCrWd95k/wX6/9fAM+U+rO6zqt
KLHciyWQeabffvtQp8D7QJUfdm4AUCCjYzBse1ytJdid6AKBTCft/VBqjllgAixgsgADHFcIOExklPpkMnGHbDEhJxTX4N9Vawqe
lVJOroj7uIVxRqnq0/MWT6jrovhMZByrsxV0A/dYCMrKBUtU7gQL273IIq8rbVszL/7smgAAxzEpXsLa68sIcAMzD+t3CfJIAAbs
51pLWwdcbTzTOE8cYWP4rU8T0RnX9OR7i6gHUvFtA5SfzvR4qUC1F+nOqjd1apEyC63MZ8Uwm2A4PPbJPr3O3ZAkDMLBeesq219B
j8vU+sO93nqJtFIjRSaGPEynX+3AgVUMQgUG0U0I1y0x0pyivoG3o8LhNw0gQWUKlzoipCD8vLYux3/4RsRncnhoyV3ZOsBl59hu
d4ZKTjcrbA0iENW1ZbETCSPVVCqQsBgHoK6Q1p2oTDSXXbjk5/S4o6y3MUs/57BkLcYtGIuVSy2xlyYNN+QRWMwmvi5smEvAE6og
qoM7TrHm0sLje9E4HwLvY8/wp3/7tIHwnpX70QrOyxKzxpymDDnbXTkYRNoCna/qf43mwzbA/+w/rueSCq9nf70VqGCnZ1ANbdws
rM86+iHZujQlaFiWZUuWWStjm1y59rDlM8kCvP+dKlMWmgP41OP1K4A=`.replace(/\s+/g, "");

/* ---------- local mirror: bundle + assets only ---------- */
const mirror = createServer((req, res) => {
  try {
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/" || path === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(readFileSync(join(BUNDLE_DIR, "index.html")));
    }
    if (path.startsWith("/assets/") && existsSync(join(BUNDLE_DIR, path))) {
      const ext = path.split(".").pop();
      const mime = { js: "text/javascript", json: "application/json",
        bin: "application/octet-stream" }[ext] || "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      return res.end(readFileSync(join(BUNDLE_DIR, path)));
    }
    res.writeHead(404); res.end("nf");
  } catch (e) { res.writeHead(502); res.end(String(e)); }
});
await new Promise(r => mirror.listen(0, "127.0.0.1", r));
const LOCAL = `http://127.0.0.1:${mirror.address().port}`;

/* ---------- headless Chromium via CDP ---------- */
const shell = join(homedir(),
  ".cache/ms-playwright/chromium_headless_shell-1200/chrome-headless-shell-linux64/chrome-headless-shell");
const proc = spawn(existsSync(shell) ? shell : "chromium",
  ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
   "--user-data-dir=/tmp/arkpile-golden-chrome", "about:blank"],
  { stdio: ["ignore", "pipe", "pipe"] });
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
let id = 0; const pending = new Map(), consoleErrors = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  else if (m.method === "Runtime.exceptionThrown")
    consoleErrors.push(m.params.exceptionDetails?.exception?.description || "exception");
};
const send = (method, params = {}, sessionId) => new Promise(res => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const { result: { targetId } } = await send("Target.createTarget", { url: "about:blank" });
const { result: { sessionId } } = await send("Target.attachToTarget", { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
await page("Page.enable"); await page("Runtime.enable");
await page("Emulation.setDeviceMetricsOverride",
  { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
const evaluate = async expr => {
  const r = await page("Runtime.evaluate",
    { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails)
    throw new Error(r.result.exceptionDetails.exception?.description || "eval error");
  return r.result?.result?.value;
};
const waitFor = async (expr, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await evaluate(expr).catch(() => false)) return true;
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
};

await page("Page.navigate", { url: LOCAL + "/" });
assert(await waitFor("typeof enrolFiles==='function' && typeof heicToCanvas==='function'", 30000),
  "app did not boot");
await evaluate(`window.__goldenBeacons=[];
  window.__arkpileBeacon=(stage,detail)=>{window.__goldenBeacons.push(stage+" "+(detail||""));};
  window.__goldenHeicBytes=Uint8Array.from(atob("${HEIC_B64}"),c=>c.charCodeAt(0));`);

await test("G1 HEIC decode to canvas (bundled libheif)", async () => {
  const out = await evaluate(`(async () => {
    const file = new File([window.__goldenHeicBytes], "golden.heic", {type:"image/heic"});
    const info = await heifInfo(file);
    const canvas = await imageToCanvas(file, 1024);
    const px = canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
    let sum=0,sum2=0,n=0;
    for (let i=0;i<px.length;i+=4000){const v=px[i];sum+=v;sum2+=v*v;n++;}
    const mean=sum/n, sd=Math.sqrt(Math.max(0,sum2/n-mean*mean));
    return {label:info&&info.label, w:canvas.width, h:canvas.height, sd:Math.round(sd)};
  })()`);
  assert(out.label && /HEIF/.test(out.label), "heifInfo label " + JSON.stringify(out));
  assert(out.w === 640 && out.h === 480, "canvas " + out.w + "x" + out.h);
  assert(out.sd > 5, "decoded canvas looks blank, sd=" + out.sd);
  return `label=${out.label} canvas=${out.w}x${out.h} pixelSd=${out.sd}`;
});

await test("G2+G5 HEIC enrolment survives dying picker handle, beacons fire", async () => {
  /* Detector stubbed (headless TF backend hangs; detector quality is
     covered by seeded E2E + phone). HEIC decode, materialize, picker
     and beacons under test are all real. */
  await evaluate(`setPeople(["Kid","Tot"]); gotoStep("add"); renderFaceRefs(); renderFaceSetup();
    loadFaceLib = async () => window.faceapi;
    detectFacesIn = async (source) => {
      const canvas = await imageToCanvas(source, 1024);
      return { canvas, faces: [], boxes: [] };
    };`);
  const started = await evaluate(`(() => {
    const bytes = window.__goldenHeicBytes;
    let reads = 0;
    const dying = new File([bytes], "golden.heif", {type:"image/heif"});
    /* Picker temp file dies after first read: materialize-at-selection
       is the only read that may touch the original handle. */
    Object.defineProperty(dying, "arrayBuffer", { value: async () => {
      reads++;
      if (reads > 1) throw new DOMException("backing file gone", "NotReadableError");
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }});
    window.__goldenReads = () => reads;
    window.__goldenEnrol = enrolFiles("Kid", [dying]);
    return true;
  })()`);
  assert(started, "enrolment did not start");
  /* Sample has no face: decode success = picker modal, not a skip.
     A decode failure would end enrolment with a Skipped line and
     no modal — that is the regression this guards. */
  const modal = await waitFor(
    "!document.querySelector('#face-picker').classList.contains('hidden')", 90000);
  const state1 = await evaluate(`({
    modalText: document.querySelector('#fp-card')?.innerText.slice(0,200) || "",
    beacons: window.__goldenBeacons.slice(),
    reads: window.__goldenReads(),
    status: document.querySelector('#face-status')?.innerText.slice(0,300) || "",
    enrolBusy: state.enrolBusy, faceBusy: state.faceBusy,
    headline: document.body.innerText.slice(0,400),
  })`);
  assert(modal, "picker modal never appeared (decode failed?): " + JSON.stringify(state1));
  assert(state1.reads === 1, "original handle read " + state1.reads + "x, want exactly 1 (materialize)");
  assert(state1.beacons.some(b => b.startsWith("enrol-materialized") && /n=1/.test(b) && /fail=0/.test(b)),
    "enrol-materialized beacon " + JSON.stringify(state1.beacons));
  assert(state1.beacons.some(b => b.startsWith("enrol-start")), "enrol-start beacon missing");
  assert(!state1.beacons.some(b => b.startsWith("enrol-skip")),
    "enrol-skip fired: " + JSON.stringify(state1.beacons));
  await evaluate("document.querySelector('#fp-skip')?.click()");
  const done = await waitFor(
    "window.__goldenBeacons.some(b=>b.startsWith('enrol-done'))", 30000);
  assert(done, "enrol-done beacon missing");
  return "modal reached after handle death, reads=1, beacons=" +
    state1.beacons.map(b => b.split(" ")[0]).join(",");
});

await test("G3 enrolment picker chosen box never jerks (rect identical)", async () => {
  const out = await evaluate(`(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 768; canvas.height = 1024;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#7a9a6d"; ctx.fillRect(0,0,768,1024);
    const boxes = [{x:150,y:300,w:200,h:240},{x:450,y:320,w:180,h:220}];
    const choice = enrolChoiceModal({person:"Kid", fileName:"golden.jpg",
      canvas, boxes, faces:[new Array(128).fill(0), new Array(128).fill(0)],
      index:0, total:1});
    await new Promise(r=>setTimeout(r,350));
    const btn = document.querySelector('.fp-face[data-fp-pick="0"]');
    if (!btn) return {error:"no fp-face", html:document.querySelector('#fp-card')?.innerText.slice(0,200)};
    const rect = () => { const r=btn.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height].map(v=>Math.round(v*10)/10); };
    const before = rect();
    btn.click();
    const animNow = getComputedStyle(btn).animationName;
    const samples = [];
    for (const wait of [0,40,80,140,200]) {
      await new Promise(r=>setTimeout(r,wait)); samples.push(rect());
    }
    const anim = animNow;
    const result = await choice;
    return {before, samples, anim, action:result.action, faceIndex:result.faceIndex};
  })()`);
  assert(!out.error, JSON.stringify(out));
  assert(out.anim === "fpChosen", "chosen animation is " + out.anim + ", want fpChosen");
  for (const s of out.samples)
    assert(JSON.stringify(s) === JSON.stringify(out.before),
      `box jerked: before=${out.before} sample=${s}`);
  assert(out.action === "pick" && out.faceIndex === 0, "choice " + JSON.stringify(out));
  return `rect=${out.before} identical across ${out.samples.length} samples, anim=${out.anim}`;
});

await test("G4 Tag selected face box never jerks (rect identical)", async () => {
  const out = await evaluate(`(async () => {
    const stage = document.createElement("div");
    stage.style.cssText = "position:relative;width:360px;height:480px";
    stage.innerHTML = '<button class="face-box selected" style="position:absolute;left:20%;top:30%;width:25%;height:20%"></button>' +
      '<span class="face-tag-label">Kid</span>';
    document.body.appendChild(stage);
    const btn = stage.querySelector(".face-box");
    const rect = () => { const r=btn.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height].map(v=>Math.round(v*10)/10); };
    const samples = [];
    for (const wait of [0,50,110,220,420]) {
      await new Promise(r=>setTimeout(r,wait)); samples.push(rect());
    }
    const anim = getComputedStyle(btn).animationName;
    stage.remove();
    return {samples, anim};
  })()`);
  assert(/faceSelectPulse/.test(out.anim), "selected animation is " + out.anim);
  const first = JSON.stringify(out.samples[0]);
  for (const s of out.samples)
    assert(JSON.stringify(s) === first, `tag box jerked: ${first} vs ${s}`);
  return `rect=${first} identical across ${out.samples.length} samples, anim=${out.anim}`;
});

await test("G6 test activity kept through ref sync", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const seg = shared.slice(shared.indexOf("async function syncRefs()"),
    shared.indexOf("/* ---------- hooks into the app ---------- */"));
  assert(/__arkpileActiveTestActivity\(\)/.test(seg),
    "syncRefs does not consult the active test activity");
  assert(!/const aid = window\.__arkpileNewActivity\("face"\);/.test(seg),
    "syncRefs unconditionally mints a face- activity (clobbers test)");
  for (const m of [/api\("\/api\/bootstrap", \{ activityId: aid \}\)/,
      /presign\("PUT", job\.key, aid\)/, /activityId: aid,[\s\S]*?\/api\/refs|\/api\/refs[\s\S]*?activityId: aid/,
      /beacon\("face-refs-done"[^;]*aid\)/])
    assert(m.test(seg), "syncRefs missing explicit test activity: " + m);
  /* Functional: the helper itself, extracted verbatim, recovers the
     saved test id even after a face- activity clobbered current. */
  const helper = shared.match(
    /window\.__arkpileActiveTestActivity = \(\) => \{[\s\S]*?\n  \};/)[0];
  const out = await evaluate(`(() => {
    ${helper.replace(/`/g, "\\`")}
    localStorage.setItem("arkpile_test_activity", JSON.stringify(
      {aid:"test-golden123", label:"golden", at:Date.now()}));
    window.__arkpileCurrentActivity = "face-clobbered123";
    const recovered = window.__arkpileActiveTestActivity();
    localStorage.setItem("arkpile_test_activity", JSON.stringify(
      {aid:"test-golden123", label:"golden", at:Date.now()-3*3600e3}));
    const expired = window.__arkpileActiveTestActivity();
    localStorage.removeItem("arkpile_test_activity");
    return {recovered, expired};
  })()`);
  assert(out.recovered === "test-golden123", "helper recovered " + out.recovered);
  assert(out.expired === "", "expired marker still active: " + out.expired);
  return "syncRefs reuses test aid explicitly; helper recovers clobbered current, expiry honoured";
});

await test("G7 ref sync upload bounded lanes (parallel, capped)", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const seg = shared.slice(shared.indexOf("async function syncRefs()"),
    shared.indexOf("/* ---------- hooks into the app ---------- */"));
  assert(/uploadLanes = Math\.min\(4, uploadJobs\.length\)/.test(seg),
    "ref upload lanes not bounded at 4");
  assert(/__arkpileRunLanes\(uploadJobs, uploadLanes/.test(seg),
    "syncRefs does not run uploads through bounded lanes");
  assert(/face-refs-up-start/.test(seg) && /upMs=/.test(seg),
    "ref upload timing beacons missing");
  /* Functional: the lane runner verbatim, 20 jobs x 60ms. Sequential
     would be 1200ms; 4 lanes = 5 waves ~300ms, max 4 in flight. */
  const helper = shared.match(
    /window\.__arkpileRunLanes = async \(items, lanes, worker\) => \{[\s\S]*?\n  \};/)[0];
  const out = await evaluate(`(async () => {
    ${helper}
    let active = 0, maxActive = 0, done = 0;
    const t0 = Date.now();
    await window.__arkpileRunLanes(
      Array.from({length: 20}, (_, i) => i), 4, async () => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise(r => setTimeout(r, 60));
        active--; done++;
      });
    return {maxActive, done, ms: Date.now() - t0};
  })()`);
  assert(out.done === 20, "lanes done=" + out.done);
  assert(out.maxActive === 4, "max concurrent=" + out.maxActive + ", want exactly 4 (bounded + parallel)");
  assert(out.ms < 700, "20x60ms in 4 lanes took " + out.ms + "ms (sequential=1200ms)");
  return `20 jobs, maxConcurrent=${out.maxActive}, ${out.ms}ms vs 1200ms sequential`;
});

await test("G8 enrolment preparing feedback immediate + counts advance", async () => {
  await evaluate(`setPeople(["Kid","Tot"]); gotoStep("add"); renderFaceRefs(); renderFaceSetup();
    loadFaceLib = async () => window.faceapi;
    detectFacesIn = async () => ({canvas: Object.assign(document.createElement("canvas"),
      {width:100, height:100}), faces: [], boxes: []});
    window.__goldenBeacons.length = 0;`);
  const immediate = await evaluate(`(() => {
    const mk = name => {
      const bytes = new Uint8Array([255,216,255,224,0,16,74,70,73,70,0,1]);
      const f = new File([bytes], name, {type:"image/jpeg"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        await new Promise(r => setTimeout(r, 300)); /* slow picker read */
        return bytes.buffer.slice(0);
      }});
      return f;
    };
    window.__g8Enrol = enrolFiles("Kid", [mk("a.jpg"), mk("b.jpg"), mk("c.jpg")]);
    /* Same tick: no await has run yet beyond enrolFiles' sync head. */
    const status = document.querySelector("#ref-0-status");
    const btn = document.querySelector('[data-enrol="Kid"]');
    return {
      statusText: status?.innerText || "",
      hasSpinner: !!status?.querySelector(".spinner"),
      hasProgress: !!status?.querySelector('[role="progressbar"]'),
      pct: status?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      btnText: btn?.innerText || "", btnBusy: btn?.getAttribute("aria-busy"),
      enrolBusy: state.enrolBusy,
      beacons: window.__goldenBeacons.slice(),
    };
  })()`);
  assert(/Preparing 3 photos for Kid — 0 of 3/.test(immediate.statusText),
    "no immediate preparing count: " + JSON.stringify(immediate));
  assert(immediate.hasSpinner && immediate.hasProgress && immediate.pct === "0",
    "no spinner/progress immediately: " + JSON.stringify(immediate));
  assert(/Preparing photos/.test(immediate.btnText) && immediate.btnBusy === "true",
    "button not in preparing state: " + JSON.stringify(immediate));
  assert(immediate.enrolBusy, "enrolBusy not set immediately");
  assert(immediate.beacons.some(b => b.startsWith("enrol-preparing")),
    "enrol-preparing beacon missing: " + JSON.stringify(immediate.beacons));
  /* Counts advance while materializing (300ms per read). */
  const advanced = await waitFor(
    `/Preparing 3 photos for Kid — [12] of 3/.test(document.querySelector("#ref-0-status")?.innerText||"")`,
    5000);
  assert(advanced, "preparing count never advanced");
  /* Drain: skip the no-face picker for each photo until enrol-done. */
  const t0 = Date.now();
  let done = false;
  while (Date.now() - t0 < 30000) {
    done = await evaluate(
      "window.__goldenBeacons.some(b=>b.startsWith('enrol-done'))");
    if (done) break;
    await evaluate(
      "if(!document.querySelector('#face-picker').classList.contains('hidden'))" +
      "document.querySelector('#fp-skip')?.click()");
    await new Promise(r => setTimeout(r, 400));
  }
  assert(done, "enrol-done never fired after preparing phase");
  const beacons = await evaluate("window.__goldenBeacons.slice()");
  assert(beacons.some(b => b.startsWith("enrol-materialized") && /n=3/.test(b)),
    "enrol-materialized n=3 missing: " + JSON.stringify(beacons));
  return "same-tick spinner+0/3+progress, count advanced, enrol completed";
});

await test("G9 routine poll beacons suppressed under labelled test, errors pass", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  assert(/ROUTINE_POLL_STAGES/.test(shared) &&
    /poll-noise-suppressed/.test(shared),
    "shared.js routine poll suppression missing");
  assert(/stage='sync-bootstrap' AND reason=\?/.test(worker),
    "worker sync-bootstrap dedupe missing");
  /* Functional: the beacon block verbatim, fetch captured. Simulate
     poll cycles during a labelled test (human face-pick time). */
  const guard = shared.match(
    /\/\/ __arkpileUploadGuardStart([\s\S]*?)\/\/ __arkpileUploadGuardEnd/)[1];
  const block = guard + shared.slice(shared.indexOf("const beaconSeen"),
    shared.indexOf("window.__arkpileBeacon = beacon;"));
  const out = await evaluate(`(() => {
    const sent = [];
    const realFetch = window.fetch;
    window.fetch = (url, opts) => {
      const body = JSON.parse(opts.body);
      if (Array.isArray(body.batch))
        body.batch.forEach(b => sent.push(b.stage));
      else sent.push(body.stage);
      return Promise.resolve({ ok: true });
    };
    window.__arkpileSessionId = "s-golden";
    window.__arkpileCurrentActivity = "test-golden9";
    window.__arkpileActiveTestActivity = () => "test-golden9";
    const beacon = (() => { ${block} return beacon; })();
    for (let i = 0; i < 5; i++)
      beacon("merge-done", "changed=0 seen=0 catalog=0", true);
    for (let i = 0; i < 5; i++)
      beacon("backfill-candidates", "0/0", true);
    for (let i = 0; i < 3; i++) beacon("heartbeat", "catalog=0", true);
    beacon("merge-done", "changed=2 seen=2 catalog=2", true);
    beacon("merge-done", "changed=2 seen=2 catalog=2", true);
    beacon("backfill-candidates", "3/3", true);
    beacon("invariant-alert", "reason=golden", true);
    beacon("window-error", "stage=golden boom", true);
    beacon("enrol-done", "added=1 total=1 skipped=0", true);
    window.__arkpileFlushBeacons();
    const duringTest = sent.slice();
    /* Outside a test: routine repeats throttled to 5 min, not forever. */
    window.__arkpileCurrentActivity = "sync-golden9";
    window.__arkpileActiveTestActivity = () => "";
    sent.length = 0;
    beacon("merge-done", "changed=0 seen=0 catalog=0", true);
    beacon("merge-done", "changed=0 seen=0 catalog=0", true);
    window.__arkpileFlushBeacons();
    const outsideTest = sent.slice();
    window.fetch = realFetch;
    return { duringTest, outsideTest };
  })()`);
  const count = (arr, s) => arr.filter(x => x === s).length;
  assert(count(out.duringTest, "merge-done") === 3,
    "merge-done rows " + JSON.stringify(out.duringTest) +
    " want 1 routine + 2 meaningful");
  assert(count(out.duringTest, "backfill-candidates") === 2,
    "backfill rows want 1 routine + 1 meaningful: " +
    JSON.stringify(out.duringTest));
  assert(count(out.duringTest, "heartbeat") === 1,
    "heartbeat rows want 1: " + JSON.stringify(out.duringTest));
  assert(count(out.duringTest, "poll-noise-suppressed") === 1,
    "summary rows want exactly 1: " + JSON.stringify(out.duringTest));
  for (const s of ["invariant-alert", "window-error", "enrol-done"])
    assert(count(out.duringTest, s) === 1, s + " must always pass");
  assert(out.outsideTest.length === 0,
    "outside test routine diag must drop (D1 diet): " +
    JSON.stringify(out.outsideTest));
  return "13 poll cycles -> 3 routine rows + 1 summary; " +
    "meaningful/errors/enrol all passed";
});


await test("G10 Add waves: 100 dying handles, persist+release per wave", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  /* Code-path: wrapper must wave, wait previews, queue-persist and
     release per wave; app core must support wave mode. */
  for (const m of [/persistPickerFilesFirst\(all\)/,
      /__arkpilePlanAddWaves\(liveEntries, 8, 64 \* 1024 \* 1024\)/,
      /loadPersistedWave\(waveEntries\)/, /__arkpileWaitPreviewsFor\(/,
      /finalizePersistedWave\(items, waveEntries\)/,
      /releaseWaveItems\(items\)/, /beacon\("add-wave"/])
    assert(m.test(shared), "shared Add-wave path missing: " + m);
  assert(/waveOpts/.test(index) && /__arkpileWaitPreviewsFor/.test(index) &&
    /uploadQueueGet/.test(index), "index wave mode / preview drain / queue get missing");
  const planner = shared.match(
    /window\.__arkpilePlanAddWaves = \(files, maxFiles, maxBytes\) => \{[\s\S]*?\n  \};/)[0];
  const out = await evaluate(`(async () => {
    ${planner}
    maybeAutoAnalyseFaces = () => {};
    gotoStep("add");
    /* One real PNG, 100 distinct hashes via trailing bytes. */
    const c = document.createElement("canvas"); c.width = 8; c.height = 8;
    const ctx = c.getContext("2d"); ctx.fillStyle = "#a34a28";
    ctx.fillRect(0, 0, 8, 8);
    const png = new Uint8Array(await (await new Promise(r =>
      c.toBlob(r, "image/png"))).arrayBuffer());
    const reads = new Array(100).fill(0);
    const files = Array.from({length: 100}, (_, i) => {
      const bytes = new Uint8Array(png.length + 4);
      bytes.set(png); bytes.set([i, i >> 8, 0xaa, 0xbb], png.length);
      const f = new File([bytes], "golden-wave-" + i + ".png",
        {type: "image/png"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        reads[i]++;
        if (reads[i] > 1)
          throw new DOMException("backing file gone", "NotReadableError");
        return bytes.buffer.slice(0);
      }});
      return f;
    });
    const waves = window.__arkpilePlanAddWaves(files, 8, 64 * 1024 * 1024);
    let alive = 0, maxAlive = 0, offset = 0, added = 0;
    let prior = {added:0, failed:0, alreadyKnown:0, skipped:0, failedNames:[]};
    const order = [], hashes = [];
    for (let wi = 0; wi < waves.length; wi++) {
      /* materialize wave (only read of each dying handle) */
      const copies = [];
      for (const f of waves[wi]) {
        const buf = await f.arrayBuffer();
        copies.push(new File([buf], f.name, {type: f.type}));
        alive++; maxAlive = Math.max(maxAlive, alive);
      }
      order.push("materialize:" + wi);
      const result = await addFiles(copies, "golden waves",
        {offset, total: 100, final: wi === waves.length - 1, prior});
      order.push("hash-preview:" + wi);
      added += result.added;
      prior = {added: prior.added + result.added,
        failed: prior.failed + result.failed,
        alreadyKnown: prior.alreadyKnown + result.alreadyKnown,
        skipped: prior.skipped + result.skipped,
        failedNames: prior.failedNames.concat(result.failedNames)};
      const items = result.items || [];
      hashes.push(...items.map(x => x.hash));
      const drained = await window.__arkpileWaitPreviewsFor(
        items.map(x => x.hash), 60000);
      if (!drained) throw new Error("previews never drained wave " + wi);
      /* queue-persist wave, then release in-memory copies */
      for (const item of items)
        await window.__arkpileUploadQueue.put({hash: item.hash,
          blob: item.file, name: item.name, size: item.size,
          type: item.type, queuedAt: Date.now()});
      order.push("persist:" + wi);
      for (const item of items) {
        const rec = await window.__arkpileUploadQueue.get(item.hash);
        if (!rec || !rec.blob) throw new Error("queue record missing " + item.hash);
        item.file = rec.blob instanceof File ? rec.blob
          : new File([rec.blob], item.name, {type: item.type});
      }
      alive -= copies.length;
      order.push("release:" + wi);
      offset += waves[wi].length;
    }
    const queued = (await window.__arkpileUploadQueue.getAll())
      .filter(r => hashes.includes(r.hash)).length;
    for (const h of hashes) await window.__arkpileUploadQueue.delete(h);
    return {waves: waves.length, maxWave: Math.max(...waves.map(w => w.length)),
      added, maxAlive, alive, queued,
      readsMax: Math.max(...reads), readsMin: Math.min(...reads),
      summaryAdded: state.lastAddSummary && state.lastAddSummary.added,
      orderHead: order.slice(0, 4), orderTail: order.slice(-4)};
  })()`);
  assert(out.waves === 13 && out.maxWave === 8,
    "waves=" + out.waves + " maxWave=" + out.maxWave + ", want 13x<=8");
  assert(out.added === 100 && out.summaryAdded === 100,
    "added=" + out.added + " summary=" + out.summaryAdded + ", want 100/100");
  assert(out.readsMin === 1 && out.readsMax === 1,
    "picker reads min=" + out.readsMin + " max=" + out.readsMax + ", want exactly 1");
  assert(out.maxAlive <= 8 && out.alive === 0,
    "materialized alive max=" + out.maxAlive + " end=" + out.alive + ", want <=8/0");
  assert(out.queued === 100, "queue-persisted=" + out.queued + ", want 100");
  assert(JSON.stringify(out.orderHead) === JSON.stringify(
    ["materialize:0", "hash-preview:0", "persist:0", "release:0"]),
    "wave order " + JSON.stringify(out.orderHead));
  return "100 files, 13 waves, maxAlive=" + out.maxAlive +
    ", reads=1 each, queued=100, summary=100";
});

await test("G11 Persist-first stream + known requeue + mp stall guard", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  /* Code-path: persist-all before waves; known items queue until
     server confirms; restore keeps known + recovers pendingAdd;
     multipart create/complete bounded with mp-stall beacon. */
  for (const m of [/add-persist-first/, /pendingAdd: true/,
      /add-persist-recovered/, /finalizePersistedWave/,
      /const todo = window\.__arkpileDedupeUploadItems\(items\);/,
      /fetchMp\(await mpUrl\("create"\)/, /fetchMp\(await mpUrl\("complete"\)/,
      /beacon\("mp-stall"/, /multipart-.* stalled/,
      /showPreparing\(\)/, /saved " \+ saved \+/, /waiting to retry/])
    assert(m.test(shared), "shared persist-first path missing: " + m);
  assert(!/knownRemote\.has\(rec\.hash\)\) \{ dequeueUpload/.test(shared),
    "restore must not dequeue known-remote records");
  const block = shared.match(
    /\/\/ __arkpilePersistFirstStart([\s\S]*?)\/\/ __arkpilePersistFirstEnd/)[1];
  const mat = shared.match(
    /async function materializeFile\(file\) \{[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(async () => {
    const order = [], beacons = [];
    const beacon = (stage, detail) => beacons.push(stage + " " + (detail || ""));
    const setTask = () => {};
    const friendly = e => String(e && e.message || e);
    const materializedFiles = new WeakSet();
    ${mat}
    const enqueueUploadItems = async (items, reason) => {
      order.push("enqueue:" + items.length + ":" + reason);
      return {queued: items.length, refused: 0};
    };
    const uploadQueueApi = () => window.__arkpileUploadQueue;
    ${block}
    /* 100 provider handles: JS reads are forbidden — the File
       itself goes into IDB, so arrayBuffer must never be called. */
    const reads = new Array(100).fill(0);
    const files = Array.from({length: 100}, (_, i) => {
      const bytes = new Uint8Array([i, i >> 8, 1, 2, 3]);
      const f = new File([bytes], "golden-persist-" + i + ".png",
        {type: "image/png"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        reads[i]++;
        throw new DOMException("provider read failed", "NotReadableError");
      }});
      return f;
    });
    const entries = await persistPickerFilesFirst(files);
    order.push("persist-all");
    const temps = (await window.__arkpileUploadQueue.getAll())
      .filter(r => r.pendingAdd).length;
    /* Hash/preview only AFTER every original is durable in IDB. */
    order.push("hash-preview");
    const waveFiles = await loadPersistedWave(entries.slice(0, 8));
    const items = waveFiles.map((f, i) => ({hash: "h" + i, name: f.name,
      size: f.size, file: f}));
    const queued = await finalizePersistedWave(items, entries.slice(0, 8));
    const tempsAfter = (await window.__arkpileUploadQueue.getAll())
      .filter(r => r.pendingAdd).length;
    for (const e of entries)
      if (e.tempKey) await window.__arkpileUploadQueue.delete(e.tempKey);
    return {entries: entries.length,
      persisted: entries.filter(e => e.tempKey).length,
      refused: entries.filter(e => !e.tempKey).length,
      readsMin: Math.min(...reads), readsMax: Math.max(...reads),
      temps, tempsAfter, queued: queued.queued,
      waveFiles: waveFiles.length, order, beacons};
  })()`);
  assert(out.persisted === 100 && out.refused === 0,
    "persisted=" + out.persisted + " refused=" + out.refused);
  assert(out.readsMin === 0 && out.readsMax === 0,
    "direct IDB put must not JS-read picker files, reads min=" +
    out.readsMin + " max=" + out.readsMax);
  assert(out.temps === 100 && out.tempsAfter === 92,
    "temps=" + out.temps + " afterFinalize=" + out.tempsAfter);
  assert(out.waveFiles === 8 && out.queued === 8,
    "waveFiles=" + out.waveFiles + " queued=" + out.queued);
  assert(out.order[0] === "persist-all" && out.order[1] === "hash-preview",
    "order " + JSON.stringify(out.order));
  assert(out.beacons.some(b => b.startsWith("add-persist-first n=100") &&
      b.includes("lanes=3") && b.includes("direct=1")), "persist lanes beacon " + JSON.stringify(out.beacons));
  assert(out.beacons.some(b => b.startsWith("add-count-invariant") &&
      b.includes("ok=1")), "count invariant beacon " + JSON.stringify(out.beacons));
  assert(out.beacons.some(b => b.startsWith("add-persist-first n=100")),
    "beacons " + JSON.stringify(out.beacons));
  return "100 persisted first direct-to-IDB, JS reads=0" +
    ", temps 100->92 after wave finalize";
});

await test("G12 Batch surface: tick only when finished", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/updateBatchUploadState/, /__arkpileBatchUploadState/,
      /lastBatchHashes = batchHashes/])
    assert(m.test(shared), "shared batch-state path missing: " + m);
  const out = await evaluate(`(() => {
    state.lastAddSummary = {added: 100, already: 0, skipped: 0,
      skippedNames: [], total: 100};
    document.querySelector("#add-done").hidden = false;
    const read = () => { const surf=document.querySelector("#done-surface .batch-surface");
      return {title: surf.querySelector("h2").textContent,
      tick: surf.querySelector(".bs-icon").textContent,
      cls: surf.className, sub: surf.textContent}; };
    window.__arkpileBatchUploadState = {state: "uploading", added: 100,
      checked: 0, shared: 47, queued: 53, stranded: 0, total: 100};
    window.__arkpileRefreshAddSummary(true);
    const uploading = read();
    state.lastAddSummary = {added: 47, already: 0, skipped: 0,
      failed: 53, failedNames: ["x.jpg"], skippedNames: ["x.jpg"],
      total: 100};
    window.__arkpileBatchUploadState = {state: "stranded", added: 100,
      checked: 0, shared: 47, queued: 0, stranded: 53, total: 100};
    window.__arkpileRefreshAddSummary(true);
    const stranded = read();
    state.lastAddSummary = {added: 100, already: 0, skipped: 0,
      failed: 0, failedNames: [], skippedNames: [], total: 100};
    window.__arkpileBatchUploadState = {state: "preparing", added: 100,
      checked: 0, shared: 0, queued: 100, saved: 100, stranded: 0, total: 100};
    window.__arkpileRefreshAddSummary(true);
    const preparing = read();
    window.__arkpileBatchUploadState = {state: "shared", added: 100,
      checked: 0, shared: 100, queued: 0, stranded: 0, total: 100};
    window.__arkpileRefreshAddSummary(true);
    const sharedState = read();
    window.__arkpileBatchUploadState = null;
    return {uploading, stranded, preparing, sharedState};
  })()`);
  assert(out.uploading.title.includes("Uploading") &&
    out.uploading.tick !== "✓" && out.uploading.cls.includes("phase-uploading") &&
    out.uploading.sub.includes("47 of 100 shared"),
    "uploading hero " + JSON.stringify(out.uploading));
  assert(out.stranded.title.includes("re-adding") &&
    out.stranded.tick === "!" && out.stranded.cls.includes("phase-stranded") &&
    out.stranded.sub.includes("53 couldn't be saved") &&
    !out.stranded.sub.includes("skipped") &&
    !out.stranded.sub.includes("All clear"),
    "stranded hero honest copy " + JSON.stringify(out.stranded));
  assert(out.preparing.title.includes("Uploading") &&
    out.preparing.tick !== "✓" &&
    out.preparing.sub.includes("0 of 100 shared"),
    "preparing hero " + JSON.stringify(out.preparing));
  assert(out.sharedState.title.includes("Finding faces") &&
    out.sharedState.sub.includes("100 of 100 shared") &&
    out.sharedState.tick !== "✓" &&
    !/checks to go|All clear/.test(out.sharedState.sub),
    "shared hero green only when complete " +
    JSON.stringify(out.sharedState));
  return "uploading/stranded/finding surface copy + tick verified";
});

await test("G13 Pile gate: preparing, not 100 Needs", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/__arkpilePileGate/, /knownRemote\.has\(item\.hash\)/,
      /uploadQueueRecords\.has\(item\.hash\)/, /faceNeedsDetection\(item\)/])
    assert(m.test(shared), "shared pile-gate path missing: " + m);
  const out = await evaluate(`(() => {
    const savedItems = state.items, savedCatalog = state.catalog;
    const mk = hash => ({id: hash, hash, name: hash + ".jpg",
      date: new Date(), people: [], autoPeople: [], fav: false,
      del: false, file: {size: 1}, isVideo: false, faceChecked: false});
    state.items = [mk("ready"), ...Array.from({length: 100},
      (_, i) => mk("prep" + i))];
    state.catalog = new Map();
    window.__arkpilePileGate = x => x.hash === "ready";
    const gated = pileCounts();
    window.__arkpilePileGate = () => true;
    const open = pileCounts();
    window.__arkpilePileGate = null;
    state.items = savedItems; state.catalog = savedCatalog;
    return {gatedNeeds: gated.needs.length, gatedPreparing: gated.preparing,
      gatedTotal: gated.total, openNeeds: open.needs.length,
      openPreparing: open.preparing};
  })()`);
  assert(out.gatedNeeds === 1 && out.gatedPreparing === 100 &&
    out.gatedTotal === 1,
    "gated " + JSON.stringify(out));
  assert(out.openNeeds === 101 && out.openPreparing === 0,
    "open " + JSON.stringify(out));
  return "100 preparing hidden from Needs; 1 processed/shared counted";
});

await test("G14 Clear device: 0 shared, stranded + stored media clearable", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/__arkpileLocalClearInfo/, /__arkpileBeginClearLocal/,
      /__arkpileFinishClearLocal/, /localClearing/,
      /uploadQueueRecords\.clear\(\)/, /knownRemote\.clear\(\)/,
      /arkpile_mp_/])
    assert(m.test(shared), "shared clear-local path missing: " + m);
  const out = await evaluate(`(async () => {
    /* Andrew's screenshot state: nothing promoted/shared, catalog
       still sorting, stored media in IDB index, LRU maps empty. */
    state.catalog = new Map(Array.from({length: 100}, (_, i) => {
      const hash = "clear" + i;
      return [hash, {hash, name: "clear" + i + ".jpg",
        date: new Date().toISOString(), people: [], autoPeople: [],
        fav: false, del: false, status: "staging", faceChecked: false}];
    }));
    state.items = Array.from({length: 100}, (_, i) => ({
      id: "clear-item" + i, hash: "clear" + i, name: "clear" + i + ".jpg",
      date: new Date(), people: [], autoPeople: [], fav: false,
      del: false, file: {size: 1}, isVideo: false, faceChecked: false}));
    state.memories = new Map();
    state.previews.clear(); state.videos.clear();
    state.storedPreviews = new Set(Array.from({length: 51}, (_, i) => "clear" + i));
    state.storedVideos = new Set(Array.from({length: 7}, (_, i) => "clear" + i));
    localStorage.setItem("arkpile_face_queue_v1", JSON.stringify({clear0: {}}));
    await window.__arkpileUploadQueue.put({hash: "clear0",
      blob: new Blob(["x"]), name: "clear0.jpg", size: 1});
    let queued = 3, began = false, finished = false;
    window.__arkpileSharedMode = true;
    window.__arkpileLocalClearInfo = () => ({queued,
      localOnly: 49, stranded: 46, shared: 0, uploading: false});
    window.__arkpileBeginClearLocal = () => { began = true;
      return window.__arkpileLocalClearInfo(); };
    window.__arkpileFinishClearLocal = async () => { finished = true; queued = 0; };
    renderLibrary(true); renderPreviewStatus(null);
    const before = {
      clearDisabled: document.querySelector("[data-clear-library]").disabled,
      clearLabel: document.querySelector("[data-clear-library]").textContent,
      previewsDisabled: document.querySelector("#btn-clear-previews").disabled,
      videosDisabled: document.querySelector("#btn-clear-videos").disabled,
      counts: localClearCounts(),
    };
    openClearLibraryConfirm();
    const panel = document.querySelector("#clear-library-panel").innerText;
    document.querySelector("#btn-clear-confirm").click();
    const t0 = Date.now();
    while ((state.catalog.size || state.items.length || !finished) &&
        Date.now() - t0 < 15000)
      await new Promise(r => setTimeout(r, 100));
    const idbCount = async store => {
      const db = await openDB();
      return new Promise((res, rej) => {
        const rq = db.transaction(store).objectStore(store).getAll();
        rq.onsuccess = () => res((rq.result || []).length);
        rq.onerror = () => rej(rq.error);
      });
    };
    renderLibrary(true); renderPreviewStatus(null);
    return {before, panel, began, finished,
      catalog: state.catalog.size, items: state.items.length,
      storedPreviews: state.storedPreviews.size,
      storedVideos: state.storedVideos.size,
      faceQueue: localStorage.getItem("arkpile_face_queue_v1"),
      idbCatalog: await idbCount("catalog"),
      idbUploads: await idbCount("uploads"),
      idbPreviews: await idbCount("previews"),
      idbVideos: await idbCount("videos"),
      clearDisabledAfter:
        document.querySelector("[data-clear-library]").disabled,
      previewsDisabledAfter:
        document.querySelector("#btn-clear-previews").disabled,
      videosDisabledAfter:
        document.querySelector("#btn-clear-videos").disabled};
  })()`);
  assert(out.before.clearDisabled === false &&
    out.before.previewsDisabled === false &&
    out.before.videosDisabled === false,
    "clear buttons still disabled: " + JSON.stringify(out.before));
  assert(out.before.counts.catalog === 100 &&
    out.before.counts.previews === 51 && out.before.counts.videos === 7 &&
    out.before.counts.queued === 3 && out.before.counts.localOnly === 49,
    "counts " + JSON.stringify(out.before.counts));
  assert(/100 catalog/.test(out.panel) && /49 on this phone only/.test(out.panel) &&
    /51 stored previews/.test(out.panel) && /7 video copies/.test(out.panel) &&
    /face enrolments/.test(out.panel),
    "confirm panel: " + out.panel.slice(0, 300));
  assert(out.began && out.finished, "shared clear hooks not called");
  assert(out.catalog === 0 && out.items === 0 &&
    out.storedPreviews === 0 && out.storedVideos === 0 &&
    out.faceQueue === null,
    "local state remains: " + JSON.stringify(out));
  assert(out.idbCatalog === 0 && out.idbUploads === 0 &&
    out.idbPreviews === 0 && out.idbVideos === 0,
    "IDB remains: " + JSON.stringify(out));
  assert(out.clearDisabledAfter && out.previewsDisabledAfter &&
    out.videosDisabledAfter, "buttons should disable once empty");
  return "enabled at 0 shared/49 phone, catalog+batch+queue+51 previews+7 videos cleared";
});

await test("G15 Picker expiry: 3 direct persist lanes, refused excluded, deterministic orphans, count invariant", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/Math\.min\(3, all\.length\)/, /lanes=" \+ lanes/, /blob: all\[entry\.index\]/,
      /entry\.refused = true/, /liveEntries = entries\.filter/,
      /__arkpilePlanAddWaves\(liveEntries/,
      /__arkpileEntryIndex/, /__arkpileCountInvariant/,
      /add-count-invariant/, /queueRefusedAt\.has\(item\.hash\)/])
    assert(m.test(shared), "shared picker-expiry path missing: " + m);
  assert(!/entry\.file = file; \/\* wave fallback/.test(shared),
    "refused files must not fall back into catalog/piles");
  const block = shared.match(
    /\/\/ __arkpilePersistFirstStart([\s\S]*?)\/\/ __arkpilePersistFirstEnd/)[1];
  const mat = shared.match(
    /async function materializeFile\(file\) \{[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(async () => {
    const beacons = [];
    const beacon = (stage, detail) => beacons.push(stage + " " + (detail || ""));
    const setTask = () => {};
    const friendly = e => String(e && e.message || e);
    const materializedFiles = new WeakSet();
    ${mat}
    const enqueueUploadItems = async items =>
      ({queued: items.length, refused: 0});
    /* Provider-backed Files: JS reads always fail; direct IDB put
       copies the File. Expiry puts take 20ms and die after 1400ms:
       sequential needs ~2s, 3 lanes finish in ~34 rounds. */
    const realQ = window.__arkpileUploadQueue;
    const t0 = Date.now();
    let concurrent = 0, maxConcurrent = 0;
    const uploadQueueApi = () => ({
      put: async rec => {
        if ((rec.name || "").startsWith("dead-"))
          throw new DOMException("expired", "NotReadableError");
        if ((rec.name || "").startsWith("golden-expiry-") &&
            Date.now() - t0 > 1400)
          throw new DOMException("picker handle expired", "NotReadableError");
        concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent);
        await new Promise(r => setTimeout(r, 20));
        concurrent--;
        return realQ.put(rec);
      },
      get: k => realQ.get(k), delete: k => realQ.delete(k),
      getAll: () => realQ.getAll()});
    ${block}
    const reads = new Array(100).fill(0);
    const files = Array.from({length: 100}, (_, i) => {
      const bytes = new Uint8Array([i, i >> 8, 4, 5, 6]);
      const f = new File([bytes], "golden-expiry-" + i + ".png",
        {type: "image/png"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        reads[i]++;
        throw new DOMException("provider read failed", "NotReadableError");
      }});
      return f;
    });
    const entries = await persistPickerFilesFirst(files);
    const elapsed = Date.now() - t0;
    const persisted = entries.filter(e => e.tempKey).length;
    const refused = entries.filter(e => e.refused).length;
    const orderOk = entries.every((e, i) => e.index === i);
    const inv = window.__arkpileCountInvariant({selected: 100,
      persisted, refused, cancelled: 0, unique: persisted,
      shared: 7, queued: persisted - 7, stranded: refused,
      batchTotal: persisted + refused});
    const invBad = window.__arkpileCountInvariant({selected: 100,
      persisted: 81, refused: 0, cancelled: 0});
    for (const e of entries)
      if (e.tempKey) await window.__arkpileUploadQueue.delete(e.tempKey);
    /* Refused excluded: 3 dead handles never load into a wave. */
    const dead = Array.from({length: 3}, (_, i) => {
      const f = new File([new Uint8Array([9, i])], "dead-" + i + ".png",
        {type: "image/png"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        throw new DOMException("provider read failed", "NotReadableError"); }});
      return f;
    });
    const deadEntries = await persistPickerFilesFirst(dead);
    const deadWave = await loadPersistedWave(deadEntries);
    /* Deterministic orphans: duplicate name+size+lastModified,
       only entry 1 becomes an item -> entry 0 temp stays orphan,
       entry 1 temp deleted. Name+size matching deleted both. */
    const dupBytes = new Uint8Array([7, 7, 7]);
    const dupFiles = [0, 1].map(() => new File([dupBytes], "dup.png",
      {type: "image/png", lastModified: 12345}));
    const dupEntries = await persistPickerFilesFirst(dupFiles);
    const dupWave = await loadPersistedWave(dupEntries);
    const dupItems = [{hash: "duphash", name: "dup.png", size: 3,
      file: dupWave[1]}];
    await finalizePersistedWave(dupItems, dupEntries);
    const tempsLeft = [];
    for (const e of dupEntries) {
      const rec = await window.__arkpileUploadQueue.get(e.tempKey);
      tempsLeft.push(!!rec);
      if (rec) await window.__arkpileUploadQueue.delete(e.tempKey);
    }
    return {persisted, refused, elapsed, maxConcurrent, orderOk,
      readsMax: Math.max(...reads), invOk: inv.ok, invBadOk: invBad.ok,
      deadRefused: deadEntries.filter(e => e.refused).length,
      deadFileNull: deadEntries.every(e => e.file === null),
      deadWave: deadWave.length, deadAttempts: deadEntries.map(e => e.attempts), tempsLeft,
      waveEntryIdx: dupWave.map(f => f.__arkpileEntryIndex), beacons};
  })()`);
  assert(out.persisted === 100 && out.refused === 0,
    "persisted=" + out.persisted + " refused=" + out.refused +
    " elapsed=" + out.elapsed + "ms (picker expiry 1400ms)");
  assert(out.maxConcurrent > 1 && out.maxConcurrent <= 3,
    "maxConcurrent=" + out.maxConcurrent + ", want 2..3 lanes");
  assert(out.orderOk && out.readsMax === 0,
    "entry order/direct-put broken: " + JSON.stringify(out));
  assert(out.invOk && !out.invBadOk,
    "count invariant ok=" + out.invOk + " badOk=" + out.invBadOk);
  assert(out.deadRefused === 3 && out.deadFileNull && out.deadWave === 0 &&
    JSON.stringify(out.deadAttempts) === JSON.stringify([4, 4, 4]) &&
    out.beacons.some(b => b.startsWith("add-persist-fail idx=2 attempts=4")),
    "refused/retry attempts/beacon index: " + JSON.stringify(out));
  assert(JSON.stringify(out.tempsLeft) === JSON.stringify([true, false]),
    "orphan temps left=" + JSON.stringify(out.tempsLeft) +
    ", want [orphan kept, matched deleted]");
  assert(JSON.stringify(out.waveEntryIdx) === JSON.stringify([0, 1]),
    "wave entry indexes " + JSON.stringify(out.waveEntryIdx));
  assert(out.beacons.some(b => b.startsWith("add-persist-orphan n=1 idx=0")),
    "orphan beacon " + JSON.stringify(out.beacons));
  return "100/100 persisted before 1400ms expiry, maxConcurrent=" +
    out.maxConcurrent + ", elapsed=" + out.elapsed +
    "ms, refused excluded, orphan deterministic, invariant holds";
});

await test("G16 Google Photos provider: 3-lane direct put, sequential retry backoff, honest copy", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/Math\.min\(3, all\.length\)/,
      /blob: all\[entry\.index\]/, /retryDelays = \[400, 1200, 3000\]/,
      /add-persist-retry-needed.*idx=/, /add-persist-retry/, /lanes=1 delayMs=/,
      /add-persist-retry-ok.*idx=/, /add-persist-fail.*idx=/,
      /waiting to retry/, /retrying " \+ waiting \+\n?\s*" one by one/,
      /couldn't be saved; /])
    assert(m.test(shared), "shared provider-retry path missing: " + m);
  assert(!/materializeFile\(file\) : file/.test(shared),
    "persist must put the picker File directly, not materialize it");
  const block = shared.match(
    /\/\/ __arkpilePersistFirstStart([\s\S]*?)\/\/ __arkpilePersistFirstEnd/)[1];
  const mat = shared.match(
    /async function materializeFile\(file\) \{[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(async () => {
    const beacons = [], labels = [];
    const beacon = (stage, detail) => beacons.push(stage + " " + (detail || ""));
    const setTask = (kind, label) => labels.push(label);
    const friendly = e => String(e && e.message || e);
    const materializedFiles = new WeakSet();
    ${mat}
    const enqueueUploadItems = async items =>
      ({queued: items.length, refused: 0});
    /* Google Photos provider model (upload4): JS arrayBuffer reads
       fail; direct IDB put works, but the first attempt for files
       22..99 fails under contention (22 saved, 78 failed). Once
       retries run one-by-one, every file succeeds. */
    const realQ = window.__arkpileUploadQueue;
    const attempts = new Map();
    let concurrent = 0, maxConcurrent = 0;
    let retryConcurrent = 0, maxRetryConcurrent = 0;
    const uploadQueueApi = () => ({
      put: async rec => {
        const idx = Number(String(rec.hash).split(":").pop());
        const attempt = (attempts.get(idx) || 0) + 1;
        attempts.set(idx, attempt);
        const isRetry = attempt > 1;
        if (isRetry) {
          retryConcurrent++;
          maxRetryConcurrent = Math.max(maxRetryConcurrent, retryConcurrent);
        } else {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
        }
        await new Promise(r => setTimeout(r, 5));
        if (isRetry) retryConcurrent--; else concurrent--;
        if (attempt === 1 && idx >= 22)
          throw new DOMException(
            "file could not be read due to permission problems",
            "NotReadableError");
        return realQ.put(rec);
      },
      get: k => realQ.get(k), delete: k => realQ.delete(k),
      getAll: () => realQ.getAll()});
    ${block}
    let reads = 0;
    const files = Array.from({length: 100}, (_, i) => {
      const f = new File([new Uint8Array([i, 8, 8])],
        "provider-" + i + ".jpg", {type: "image/jpeg"});
      Object.defineProperty(f, "arrayBuffer", {value: async () => {
        reads++;
        throw new DOMException("provider read failed", "NotReadableError");
      }});
      return f;
    });
    const t0 = Date.now();
    const entries = await persistPickerFilesFirst(files);
    const elapsed = Date.now() - t0;
    const persisted = entries.filter(e => e.tempKey).length;
    const refused = entries.filter(e => e.refused).length;
    const recovered = entries.filter(e => e.recovered).length;
    for (const e of entries)
      if (e.tempKey) await realQ.delete(e.tempKey);
    return {persisted, refused, recovered, reads, elapsed,
      maxConcurrent, maxRetryConcurrent,
      attempts22: attempts.get(22), attempts99: attempts.get(99),
      labels, beacons};
  })()`);
  assert(out.persisted === 100 && out.refused === 0 && out.recovered === 78,
    "persisted=" + out.persisted + " refused=" + out.refused +
    " recovered=" + out.recovered + ", want 100/0/78");
  assert(out.reads === 0, "JS provider reads=" + out.reads + ", want 0");
  assert(out.maxConcurrent > 1 && out.maxConcurrent <= 3,
    "initial maxConcurrent=" + out.maxConcurrent + ", want 2..3");
  assert(out.maxRetryConcurrent === 1,
    "retry maxConcurrent=" + out.maxRetryConcurrent + ", want sequential 1");
  assert(out.attempts22 === 2 && out.attempts99 === 2 && out.elapsed >= 400,
    "retry attempts/backoff: " + JSON.stringify(out));
  assert(out.beacons.some(b =>
      b.startsWith("add-persist-retry round=1 n=78 lanes=1 delayMs=400")) &&
    out.beacons.some(b =>
      b.startsWith("add-persist-retry-needed idx=99 attempt=1")) &&
    out.beacons.some(b =>
      b.startsWith("add-persist-retry-ok idx=99 attempts=2")) &&
    out.beacons.some(b => b.startsWith("add-persist-first n=100") &&
      b.includes("lanes=3") && b.includes("direct=1") &&
      b.includes("recovered=78")),
    "provider beacons " + JSON.stringify(out.beacons.slice(-6)));
  assert(out.labels.some(l => l.includes("waiting to retry")) &&
    out.labels.some(l => l.includes("retrying 78 one by one") &&
      l.includes("saved 22 of 100")) &&
    out.labels[out.labels.length - 1].startsWith("Saved 100 of 100"),
    "honest preparing copy " + JSON.stringify(out.labels.slice(-4)));
  return "22 saved + 78 sequential-retry recovered, lanes=" +
    out.maxConcurrent + "->1, JS reads=0, elapsed=" + out.elapsed + "ms";
});


await test("G17 Restore guard during Add, chunked check, deduped upload jobs", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  for (const m of [/__arkpileRestoreDecision/, /upload-queue-restore-deferred/,
      /restoreInFlight/, /checkItemsChunked\(mine\.map/,
      /checkItemsChunked\(hashes, true\)/,
      /__arkpileDedupeUploadItems\(state\.items\)/,
      /todo = window\.__arkpileDedupeUploadItems\(todo\)/])
    assert(m.test(shared), "shared restore-guard path missing: " + m);
  assert(/i \+= 50/.test(worker) && /new Set\(\(Array\.isArray\(body\.hashes\)/.test(worker),
    "worker items/check must dedupe + chunk D1 at 50");
  assert(!/slice\(0, 200\)/.test(shared.split("reconcileOrphans")[1] || ""),
    "reconcile must not slice candidates at 200");
  const block = shared.match(
    /\/\/ __arkpileUploadGuardStart([\s\S]*?)\/\/ __arkpileUploadGuardEnd/)[1];
  const out = await evaluate(`(() => {
    ${block}
    const decisions = [
      window.__arkpileRestoreDecision({addBatchProcessing:true}),
      window.__arkpileRestoreDecision({localClearing:true, addBatchProcessing:true}),
      window.__arkpileRestoreDecision({restoreInFlight:true}),
      window.__arkpileRestoreDecision({})];
    const hashes = Array.from({length:109}, (_,i)=>"h"+i).concat(["h0","h1"]);
    const chunks = window.__arkpileChunkHashes(hashes, 50);
    const items = Array.from({length:100}, (_,i)=>({hash:"h"+i, file:{size:i+1}}))
      .concat(Array.from({length:9}, (_,i)=>({hash:"h"+i, file:{size:1}, isDupExtra:true})));
    const deduped = window.__arkpileDedupeUploadItems(items);
    const prefer = window.__arkpileDedupeUploadItems([
      {hash:"x", file:{size:1}, isDupExtra:true},
      {hash:"x", file:{size:2}}]);
    return {decisions, chunkSizes: chunks.map(c=>c.length),
      chunkTotal: chunks.flat().length, deduped: deduped.length,
      preferSize: prefer[0].file.size};
  })()`);
  assert(JSON.stringify(out.decisions) === JSON.stringify(
    ["defer-add","skip-clearing","join-inflight","run"]),
    "restore decisions " + JSON.stringify(out.decisions));
  assert(JSON.stringify(out.chunkSizes) === JSON.stringify([50,50,9]) &&
    out.chunkTotal === 109, "chunks " + JSON.stringify(out.chunkSizes));
  assert(out.deduped === 100 && out.preferSize === 2,
    "deduped=" + out.deduped + " preferSize=" + out.preferSize);
  return "restore defer-add, chunks 50/50/9, jobs 109->100";
});


await test("G18 Face auto-enable after wipe, blocked beacon, hero explain, preview chunks", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/__arkpileEnsureFaceEnabledAuto\("ref-sync"\)/,
      /preview-urls-chunks/, /__arkpileChunkHashes\(want, 50\)/])
    assert(m.test(shared), "shared face/preview path missing: " + m);
  assert((worker.match(/i \+= 50/g) || []).length >= 2,
    "worker items/check + previews/urls must both chunk D1 at 50");
  for (const m of [/face-auto-enabled/, /face-queue-blocked/,
      /__arkpilePreparingExplain\(c\.preparing,reason\)/,
      /ensureFaceEnabledAuto\("boot"\)/])
    assert(m.test(index), "index face auto-enable path missing: " + m);
  const block = index.match(
    /\/\* __arkpileFaceAutoEnableStart \*\/([\s\S]*?)\/\* __arkpileFaceAutoEnableEnd \*\//)[1];
  const out = await evaluate(`(() => {
    ${block}
    return {
      decisions: [
        window.__arkpileFaceAutoEnableDecision({stored:null,refsReady:true,faceEnabled:false}),
        window.__arkpileFaceAutoEnableDecision({stored:"0",refsReady:true,faceEnabled:false}),
        window.__arkpileFaceAutoEnableDecision({stored:null,refsReady:false,faceEnabled:false}),
        window.__arkpileFaceAutoEnableDecision({stored:"1",refsReady:true,faceEnabled:true})],
      blocked: [
        window.__arkpileFaceBlockedReason({uploading:true,refsReady:true,faceEnabled:true,due:5}),
        window.__arkpileFaceBlockedReason({refsReady:false,faceEnabled:false,due:5}),
        window.__arkpileFaceBlockedReason({refsReady:true,faceEnabled:false,stored:"0",due:5}),
        window.__arkpileFaceBlockedReason({refsReady:true,faceEnabled:true,due:0}),
        window.__arkpileFaceBlockedReason({refsReady:true,faceEnabled:true,due:3})],
      heroOff: window.__arkpilePreparingExplain(100,"explicit-off"),
      heroNoRefs: window.__arkpilePreparingExplain(100,"no-refs"),
      heroAuto: window.__arkpilePreparingExplain(100,"")};
  })()`);
  assert(JSON.stringify(out.decisions) === JSON.stringify(
    ["auto-enable","explicit-off","no-refs","already-on"]),
    "decisions " + JSON.stringify(out.decisions));
  assert(JSON.stringify(out.blocked) === JSON.stringify(
    ["uploading","no-refs","explicit-off","none-due",""]),
    "blocked " + JSON.stringify(out.blocked));
  assert(/face checking is off/.test(out.heroOff) &&
    /enrol faces/.test(out.heroNoRefs) &&
    /auto-enables from enrolment/.test(out.heroAuto),
    "hero explain " + JSON.stringify(out));
  return "wipe+refs auto-enable, explicit-off respected, hero explains";
});


await test("G19 Face due full universe, upload guards, preview lanes, backfill single-flight", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  /* Face due: queue counts/hero/export must use uncheckedFull.
     Gated unchecked is empty exactly when Preparing=100. */
  for (const m of [/uncheckedFull:allIt\.filter\(faceUnchecked\)/,
      /faceQueueCounts\(pileCounts\(\)\.uncheckedFull\)/,
      /due:faceQueueCounts\(c\.uncheckedFull\|\|\[\]\)\.due/,
      /faceQueueExplain\(c\.uncheckedFull\)/])
    assert(m.test(index), "index face-due-full path missing: " + m);
  assert(!/pileCounts\(\)\.unchecked(?![A-Za-z])/.test(index),
    "face queue must not count gated unchecked");
  /* Upload guards + preview/backfill wiring. */
  for (const m of [/__arkpileLocalOnlyDecision\(\{/,
      /handleLocalOnlyInFlight/,
      /if \(localClearing \|\| uploading\) return; \/\* upload-done reschedules \*\//,
      /decision === "defer-add" \|\| decision === "defer-upload"/,
      /preview-attach-flush/,
      /__arkpilePreviewAttachPlan\(\s*jobs\.length, uploadConcurrency\(\)\)\.lanes/,
      /backfillQueuedByHash/,
      /__arkpileMergeBackfill\(/,
      /decision === "join-inflight"\) return backfillInFlight/])
    assert(m.test(shared), "shared guard/preview path missing: " + m);
  assert(!/await flushDeferredPreviews\(\)/.test(shared),
    "preview attach must not block upload/face release");
  const uploadDone = shared.indexOf(
    'window.dispatchEvent(new Event("arkpile:upload-done"))');
  const previewFlush = shared.indexOf("flushDeferredPreviews().catch", uploadDone);
  const backfillResume = shared.indexOf("resumeBackfillPreviews();", uploadDone);
  assert(uploadDone >= 0 && previewFlush > uploadDone &&
    backfillResume > uploadDone,
    "face release must precede preview/backfill drains");
  const block = shared.match(
    /\/\/ __arkpileUploadGuardStart([\s\S]*?)\/\/ __arkpileUploadGuardEnd/)[1];
  const out = await evaluate(`(() => {
    ${block}
    const merged = window.__arkpileMergeBackfill(
      [{hash:"a",v:1},{hash:"b",v:1}],
      [{hash:"b",v:2},{hash:"c",v:1},{hash:"c",v:3}]);
    return {
      restore: [
        window.__arkpileRestoreDecision({uploading:true}),
        window.__arkpileRestoreDecision({})],
      localOnly: [
        window.__arkpileLocalOnlyDecision({me:true,syncSettled:true,uploading:true}),
        window.__arkpileLocalOnlyDecision({me:true,syncSettled:true,handleInFlight:true}),
        window.__arkpileLocalOnlyDecision({me:true,syncSettled:true}),
        window.__arkpileLocalOnlyDecision({me:false,syncSettled:true})],
      preview: [
        window.__arkpilePreviewAttachPlan(100,4),
        window.__arkpilePreviewAttachPlan(2,4),
        window.__arkpilePreviewAttachPlan(100,2)],
      backfill: [
        window.__arkpileBackfillDecision({backfillInFlight:true,queued:5}),
        window.__arkpileBackfillDecision({uploading:true,queued:5}),
        window.__arkpileBackfillDecision({queued:0}),
        window.__arkpileBackfillDecision({queued:5})],
      merged: merged.map(x => x.hash + x.v),
    };
  })()`);
  assert(JSON.stringify(out.restore) ===
    JSON.stringify(["defer-upload","run"]), "restore " + JSON.stringify(out));
  assert(JSON.stringify(out.localOnly) === JSON.stringify(
    ["defer-upload","join-inflight","run","skip-unsynced"]),
    "localOnly " + JSON.stringify(out));
  assert(JSON.stringify(out.preview.map(x => x.lanes)) ===
    JSON.stringify([4,2,2]) &&
    out.preview.every(x => x.releaseFaceBeforeAttach),
    "preview plan " + JSON.stringify(out));
  assert(JSON.stringify(out.backfill) === JSON.stringify(
    ["join-inflight","defer-upload","idle","run"]),
    "backfill " + JSON.stringify(out));
  assert(JSON.stringify(out.merged) === JSON.stringify(["a1","b2","c3"]),
    "merged " + JSON.stringify(out));
  return "due=full universe, local-only defer-upload, preview lanes<=4 after face, backfill merged";
});

await test("G20 Checks unique, preparing progress/stages, stale pill, count overlap", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  /* Stale Checking-100 pill: every uploadBatch exit clears it. */
  assert(/clearTask\("upload"\);[\s\S]{0,220}pull\(false\)/.test(shared),
    "all-existing exit must clear upload task");
  assert(/Checking \\d\+ items\? to upload/.test(shared),
    "upload-done must sweep stale Checking pill");
  /* Count animation: fade only, reserved digit width. */
  assert(/\.count-changed\{animation:countFade/.test(index),
    "count-changed must be transform-free");
  assert(/el\.style\.minWidth=/.test(index), "count width must be reserved");
  const out = await evaluate(`(() => {
    const items = n => Array.from({length:n},(_,i)=>({hash:"h"+i}));
    /* 30 Dec video: 20 needs + 81 autoreview + 20 burst groups
       over 100 items showed 121 checks. Unique items only. */
    const needs = items(20);
    const autoreview = Array.from({length:81},(_,i)=>({hash:"h"+(i+7)}));
    const bursts = Array.from({length:20},(_,g)=>({items:[
      {hash:"h"+(g*3)},{hash:"h"+(g*3+1)},{hash:"h"+(g*3+2)}]}));
    const checks = window.__arkpileChecksTotal(
      {needs, autoreview, burstGroupsLeft:bursts,
       duplicateGroupsUnresolved:[{items:[{hash:"h0"},{hash:"h0"}]}]});
    window.__arkpileBatchUploadState={state:"shared",shared:100,queued:0,stranded:0,total:100};
    window.__arkpileUploading=false; state.addBusy=false; state.faceBusy=false;
    const c = {total:51, preparing:49, uncheckedFull:items(49),
      gatedItems:[], preparingItems:[]};
    const p1 = window.__arkpilePreparingProgress(c, 1000000);
    c.total = 61; c.preparing = 39;
    const p2 = window.__arkpilePreparingProgress(c, 1010000);
    const stagesMid = window.__arkpileStageStates(c);
    c.total = 100; c.preparing = 0;
    const stagesDone = window.__arkpileStageStates(c);
    return {checks, p1, p2, stagesMid, stagesDone,
      html: (() => { c.total=61; c.preparing=39;
        return window.__arkpilePreparingProgress(c,1020000) &&
          document.body.innerHTML.length >= 0; })()};
  })()`);
  assert(out.checks <= 100 && out.checks === 88,
    "checks must be unique items <=100, got " + out.checks);
  assert(out.p1.pct === 51 && out.p1.checked === 51 && out.p1.total === 100,
    "preparing pct/checked " + JSON.stringify(out.p1));
  assert(out.p2.etaSec === 45,
    "ETA bucketed (10 in 10s, 39 left ~39s -> 45s bucket) got " +
    out.p2.etaSec);
  assert(JSON.stringify(out.stagesMid) ===
    JSON.stringify(["done","doing","doing","doing"]),
    "stages mid (overlap active, ticks only finished) " +
    JSON.stringify(out.stagesMid));
  assert(out.stagesDone.slice(1).every(x => x === "done"),
    "stages done " + JSON.stringify(out.stagesDone));
  for (const m of [/batch-surface/, /stageListHTML\(c,m\)/,
      /hero-preparing-progress/, /checks waiting|checksWord/])
    assert(m.test(index), "preparing UX missing: " + m);
  assert(!/prep-thumbs|prep-thumb/.test(index),
    "Preparing must not show preview thumbnails (upload7)");
  return "checks=88 unique (was 121), ETA bucketed, stages persist, pill cleared";
});


await test("G21 D1 diag diet: routine dropped, batched, indexes dropped", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  for (const m of [/DROP INDEX IF EXISTS idx_upload_log_ts/,
      /DROP INDEX IF EXISTS idx_upload_log_stage/,
      /ROUTINE_LOG_STAGES/, /Array\.isArray\(body\.batch\)/,
      /dropped: "routine"/])
    assert(m.test(worker), "worker diag diet missing: " + m);
  assert(!/CREATE INDEX IF NOT EXISTS idx_upload_log_(ts|stage)/.test(worker),
    "ts/stage indexes must not be recreated");
  for (const m of [/beaconQueue/, /flushBeacons/, /__arkpileDiagDecision/])
    assert(m.test(shared), "shared diag diet missing: " + m);
  const block = shared.match(
    /\/\/ __arkpileUploadGuardStart([\s\S]*?)\/\/ __arkpileUploadGuardEnd/)[1];
  const out = await evaluate(`(() => { ${block}
    return [
      window.__arkpileDiagDecision("heartbeat", "s-1"),
      window.__arkpileDiagDecision("heartbeat", "test-upload9-x"),
      window.__arkpileDiagDecision("invariant-alert", "s-1"),
      window.__arkpileDiagDecision("preview-attached", "upload-1"),
      window.__arkpileDiagDecision("fg-done", "upload-1")];
  })()`);
  assert(JSON.stringify(out) === JSON.stringify(
    ["drop-routine","log","log","drop-routine","log"]),
    "diag decision " + JSON.stringify(out));
  return "routine dropped outside tests, errors/tests log, batch+index diet";
});


await test("G22 Stage counts/title coherence, no duplicate Preparing", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  /* Upload6 screenshots: title "Finding faces 75%" with Finding
     checked + Auto-tagging active; all stages ellipsis none done;
     duplicate Preparing pill + floating pill. */
  assert(!/state\.faceBusy\?2:/.test(index),
    "paintProcessing must not map faceBusy to stage 2");
  assert(!/Preparing '\+c\.preparing\+' — uploading/.test(index),
    "duplicate Preparing pill must be gone");
  assert(/procVisible && !t\.failed/.test(shared),
    "floating pill must hide while Add processing visible");
  const out = await evaluate(`(() => {
    const items = n => Array.from({length:n},(_,i)=>({hash:"h"+i}));
    window.__arkpileBatchUploadState={state:"shared",shared:100,queued:0,stranded:0,total:100};
    window.__arkpileUploading=false; state.addBusy=false; state.faceBusy=false;
    const c = {total:75, preparing:25, uncheckedFull:items(25),
      gatedItems:[], preparingItems:[], autoreview:items(88),
      autoTagged:items(88), needs:items(25),
      burstGroups:items(21), burstGroupsLeft:items(21)};
    return {states: window.__arkpileStageStates(c),
      counts: window.__arkpileStageCounts(c),
      prog: window.__arkpilePreparingProgress(c, 2000000)};
  })()`);
  assert(JSON.stringify(out.states) ===
    JSON.stringify(["done","doing","doing","doing"]),
    "75 checked/25 preparing states " + JSON.stringify(out.states));
  assert(out.counts[1].count === "75 of 100 checked" &&
    out.counts[1].pct === 75,
    "finding count " + JSON.stringify(out.counts[1]));
  assert(/88 tagged/.test(out.counts[2].count) &&
    /21 groups so far/.test(out.counts[3].count),
    "stage counts " + JSON.stringify(out.counts));
  assert(out.prog.stage === "Finding faces & auto-tagging" &&
    out.prog.checked === 75 && out.prog.pct === 75,
    "progress stage/checked " + JSON.stringify(out.prog));
  return "75/100 checked, overlap stages active, counts shown";
});


await test("G23 Test inheritance, preview retry, faceChecked sync, safe speed", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  /* Inheritance: shared always overrides boot minter; boot minter
     itself inherits; api/beacon defaults consult active test. */
  for (const m of [/Test-activity inheritance/,
      /window\.__arkpileNewActivity = kind => \{[\s\S]*?__arkpileActiveTestActivity\(\)/,
      /const activityId = opts\.activityId \|\|[\s\S]*?__arkpileActiveTestActivity/,
      /const aid = activityId \|\|[\s\S]*?__arkpileActiveTestActivity/])
    assert(m.test(shared), "shared inheritance missing: " + m);
  assert(/__arkpileActiveTestActivity=function/.test(worker) &&
    /kind!=='test'/.test(worker),
    "boot watchdog minter must inherit labelled test");
  assert(!/if \(!window\.__arkpileNewActivity\)/.test(shared),
    "shared must override boot minter, not defer to it");
  /* Preview retry + reason beacon + hydrate stored preview. */
  for (const m of [/__arkpilePreviewRetryDecision/,
      /preview-attach-fail", "reason=" \+ stage/,
      /retried=" \+ retried/,
      /hydratePreview\(item\.hash\)/])
    assert(m.test(shared), "preview retry missing: " + m);
  /* Push flush at face-run end + reconcile before counts. */
  assert(/__arkpileFlushPushes/.test(shared), "flush pushes missing");
  for (const m of [/reconcileFaceCheckedStale\(pileUniverse\(\)\.filter\(faceUnchecked\)\);[\s\S]*?__arkpileFlushPushes/,
      /totalFaces=item\.isVideo/,
      /if\(uncertain\)item\.faceChecked=false;/,
      /warmFaceModelIdle/,
      /deadlineAt:Date\.now\(\)\+7000/,
      /deadlineAt:Date\.now\(\)\+12000/])
    assert(m.test(index), "index faceChecked/speed missing: " + m);
  const block = shared.match(
    /\/\/ __arkpileUploadGuardStart([\s\S]*?)\/\/ __arkpileUploadGuardEnd/)[1];
  const out = await evaluate(`(() => { ${block}
    return [
      window.__arkpilePreviewRetryDecision("no-blob", 0),
      window.__arkpilePreviewRetryDecision("no-blob", 2),
      window.__arkpilePreviewRetryDecision("put", 0),
      window.__arkpilePreviewRetryDecision("put", 1),
      window.__arkpilePreviewRetryDecision("skip", 0)];
  })()`);
  assert(JSON.stringify(out) === JSON.stringify(
    ["retry-delay","backfill","retry-delay","backfill","backfill"]),
    "preview retry decisions " + JSON.stringify(out));
  return "children inherit test, no-blob requeues x2, flush+reconcile, video bounded";
});


await test("G24 One surface, slim header, bottom clearance", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/surfaceVisible/, /t\.id === "faces"/,
      /Adding previews\\u2026/, /top:calc\(env\(safe-area-inset-top,0px\) \+ 10px\)/,
      /max-width:min\(44vw,196px\)/])
    assert(m.test(shared), "shared one-surface/header missing: " + m);
  assert(!/Shared pile updated/.test(shared), "success toast must be gone");
  assert(!/Adding previews " \+/.test(shared),
    "preview denominator must not flip in pill");
  for (const m of [/Slim sticky header \+ bottom clearance/,
      /--nav-clearance:calc\(84px/, /\.topbar \.brand\.ark-settles \.brand-tag\{display:none!important\}/, /html,body\{background:var\(--bg\)\}/, /\.wrap\{background:var\(--bg\);padding-bottom:var\(--nav-clearance\);box-sizing:border-box;min-height:100dvh\}/,
      /__arkpileHeaderCompact/, /batch-surface phase-/])
    assert(m.test(index), "index surface/header/bottom missing: " + m);
  assert(index.includes('plural(checks0,"check")+" waiting"'),
    "resume banner must say checks waiting");
  assert(!/checks left/.test(index), "checks left copy must be gone");
  assert(!/lib-sync-count/.test(index) && !/lib-sync-count/.test(shared),
    "duplicate shared-count line under Library header must be gone");
  assert(!/id="file-list"|id="done-summary"|You can leave — processing carries on/.test(index),
    "duplicate file/summary/leave surfaces must be gone");
  const out = await evaluate(`(() => {
    const items=n=>Array.from({length:n},(_,i)=>({hash:"g24-"+i}));
    const mk=(total,preparing,needs,tagged,groups)=>({total,preparing,
      needs:items(needs),autoreview:[],autoTagged:items(tagged),
      burstGroups:items(groups),burstGroupsLeft:items(groups),
      duplicateGroupsUnresolved:[],uncheckedFull:items(preparing),
      gatedItems:[],preparingItems:[]});
    const model=(c,up,opts)=>window.__arkpileBatchProgressModel(c,3000000,
      Object.assign({up,addBusy:false,uploading:false,faceBusy:false},opts||{}));
    const waves=model(mk(9,91,1,8,2),
      {state:"preparing",added:34,shared:21,checked:9,queued:79,stranded:0,total:100});
    const uploading=model(mk(7,93,1,6,3),
      {state:"uploading",added:100,shared:63,checked:7,queued:37,stranded:0,total:100},
      {uploading:true,speedBps:11.2*1048576,uploadEtaSec:40});
    const face=model(mk(58,42,9,49,14),
      {state:"shared",added:100,shared:100,checked:58,queued:0,stranded:0,total:100},
      {faceBusy:true});
    const tail=model(mk(95,5,19,71,20),
      {state:"shared",added:100,shared:100,checked:95,queued:0,stranded:0,total:100},
      {faceBusy:true,lastProgressAt:2988000});
    const paused=model(mk(41,59,5,36,11),
      {state:"uploading",added:100,shared:63,checked:41,queued:37,stranded:0,total:100},
      {paused:true,lastProgressAt:2760000});
    const completeC=mk(100,0,23,77,20);
    const complete=model(completeC,
      {state:"shared",added:100,shared:100,checked:100,queued:0,stranded:0,total:100});
    const html=window.__arkpileBatchSurfaceHTML(completeC,
      {up:{state:"shared",added:100,shared:100,checked:100,queued:0,stranded:0,total:100},
       addBusy:false,uploading:false,faceBusy:false});
    const topbar=document.querySelector(".topbar");
    const mark=document.querySelector(".brand.ark-settles .ark-mark");
    const tag=document.querySelector(".brand.ark-settles .brand-tag");
    const before={position:getComputedStyle(topbar).position,
      mark:parseFloat(getComputedStyle(mark).width),
      wrapPad:getComputedStyle(document.querySelector(".wrap")).paddingBottom,
      wrapMinH:getComputedStyle(document.querySelector(".wrap")).minHeight,
      innerH:window.innerHeight,
      bodyBg:getComputedStyle(document.body).backgroundColor,
      bodyBgImg:getComputedStyle(document.body).backgroundImage,
      wrapBg:getComputedStyle(document.querySelector(".wrap")).backgroundColor,
      libSync:!!document.querySelector("#lib-sync-count"),
      tagDisplay:getComputedStyle(tag).display,
      bodyPad:getComputedStyle(document.body).paddingBottom,
      navBottom:getComputedStyle(document.querySelector(".bottom-nav")).bottom};
    document.body.classList.add("header-compact");
    const compactTag=getComputedStyle(tag).maxHeight;
    document.body.classList.remove("header-compact");
    return {waves,uploading,face,tail,paused,complete,html,before,compactTag};
  })()`);
  assert(out.waves.phase==="waves"&&out.waves.title==="Adding your photos…"&&
    out.waves.mainCount==="34 of 100"&&
    out.waves.stages[0].count==="21 of 34 added"&&
    out.waves.stages[1].count==="9 of 34 added"&&
    out.waves.waiting===1,"waves "+JSON.stringify(out.waves));
  assert(out.uploading.phase==="uploading"&&out.uploading.mainPct===63&&
    /11\.2 MB\/s/.test(out.uploading.heartbeat)&&
    /resumes from 63/.test(out.uploading.guidanceText),
    "uploading "+JSON.stringify(out.uploading));
  assert(out.face.phase==="face"&&out.face.stages[0].state==="done"&&
    out.face.stages[1].count==="58 of 100 checked"&&out.face.waiting===9,
    "face "+JSON.stringify(out.face));
  assert(out.tail.phase==="tail"&&/last check 12s ago/.test(out.tail.heartbeat)&&
    /not stuck/.test(out.tail.sentence),"tail "+JSON.stringify(out.tail));
  assert(out.paused.phase==="paused"&&out.paused.guidanceTitle==="Safe to leave"&&
    out.paused.stages[0].state==="paused"&&out.paused.stages[3].state==="pending",
    "paused "+JSON.stringify(out.paused));
  assert(out.complete.phase==="complete"&&out.complete.title==="Your turn"&&
    out.complete.waiting===23&&out.complete.stages.every(x=>x.state==="done")&&
    /Start checking — 23 waiting/.test(out.html)&&
    !/checks to go|All clear|prep-thumb/.test(out.html),
    "complete "+JSON.stringify(out.complete));
  assert(out.before.position==="sticky"&&out.before.mark===26&&
    out.before.tagDisplay==="none"&&parseFloat(out.before.wrapMinH)===out.before.innerH&&
    out.before.bodyBgImg==="none"&&out.before.bodyBg===out.before.wrapBg&&
    out.before.libSync===false&&
    out.before.wrapPad==="96px" /* nav 72 + 12 offset + 12 gap */&&out.before.bodyPad==="0px"&&
    out.before.navBottom==="12px"&&out.compactTag==="0px",
    "header/bottom "+JSON.stringify(out.before)+" tag="+out.compactTag);
  return "6 states, checks waiting, slim-always header, flat bg wrap fills viewport, no duplicate shared line";
});



await test("G25 Push dedupe, taint, lean Promote, keeper not favourite", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/ackedPushSig/, /pushSignature/,
      /server already has exactly this/,
      /ackedPushSig\.set\(item\.hash, pushSignature\(serverClean\)\)/])
    assert(m.test(shared), "push dedupe missing: " + m);
  /* Lean Promote: one counts line, detail behind disclosure. */
  assert(/' ready · '/.test(shared) && /How Promote works/.test(shared),
    "lean Promote copy missing");
  assert(!/reviewed &amp; settled ready/.test(shared),
    "verbose Promote counts line must be gone");
  /* Taint: fetch-bytes retry, no plain-img fallback. */
  assert(/Never fall back to a plain cross-origin/.test(index),
    "taint guard missing");
  assert(!/const plain=new Image/.test(index),
    "plain tainted-img fallback must be gone");
  /* Keeper separate from favourite everywhere it matters. */
  for (const m of [/function applyKeeperToggle/,
      /burstKeeper:r\.burstKeeper===true/,
      /keepers:items\.filter\(x=>x\.burstKeeper\)/,
      /burstAfterChange\(applyKeeperToggle\(it\)\)/])
    assert(m.test(index), "keeper separation missing: " + m);
  assert(!/Keeper \/ Favourite/.test(index) &&
    !/same star as Favourite/.test(index),
    "keeper/favourite conflation copy must be gone");
  const sigFn = shared.match(/function pushSignature\(entry\) \{[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(() => {
    ${sigFn}
    const sig = pushSignature;
    const a = {hash:"h1", fav:true, burstKeeper:false, updated:"t1", _version:1};
    const b = {hash:"h1", fav:true, burstKeeper:false, updated:"t2", _version:2};
    const c = {hash:"h1", fav:true, burstKeeper:true, updated:"t2", _version:2};
    const legacy = sanitizeCatalogEntry({hash:"h2", fav:true,
      burstGroup:"burst-abc", burstReviewed:true});
    const unreviewed = sanitizeCatalogEntry({hash:"h3", fav:true,
      burstGroup:"burst-abc", burstReviewed:false});
    return {same: sig(a) === sig(b), diff: sig(a) !== sig(c),
      legacyKeeper: legacy.burstKeeper, legacyFav: legacy.fav,
      unreviewedKeeper: unreviewed.burstKeeper};
  })()`);
  assert(out.same && out.diff, "push signature " + JSON.stringify(out));
  assert(out.legacyKeeper === true && out.legacyFav === true &&
    out.unreviewedKeeper === false,
    "burstKeeper migration " + JSON.stringify(out));
  return "identical pushes skipped, no tainted fallback, lean Promote, keeper≠favourite";
});


await test("G26 Increment1 export/restore/burst integrity", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  for (const m of [/Reserve every generated name/, /existingExportPaths/,
      /changed or missing since export/, /priorStatus/,
      /ZIP download started/, /planCatalogImport/,
      /Restore preview:/, /keep current edits/,
      /Back up tags and Memories/, /Download requested\.<\/b> Check that the file is saved/])
    assert(m.test(index), "increment1 index missing: " + m);
  assert(!/No photos or face data inside/.test(index) &&
    !/Safe to clear now/.test(index) && !/ZIP downloaded/.test(index),
    "overstated backup/ZIP copy must be gone");
  for (const m of [/e\.burstKeeper === true/, /promote-scan/,
      /LIMIT 500 OFFSET/])
    assert(m.test(worker), "increment1 worker missing: " + m);
  assert(!/burstReviewed === true && !e\.fav/.test(worker),
    "worker must not use fav as keeper");
  const eligFn = worker.match(/function promoteEligibility\(row, groupReviewed\) \{[\s\S]*?\n\}/)[0];
  const out = await evaluate(`(async () => {
    const d = new Date(2026, 11, 24);
    const sel = ["IMG.jpg", "IMG.jpg", "IMG-2.jpg"].map((name, i) =>
      ({ id: "e" + i, name, date: d }));
    const paths = [...exportPathsFor(sel).values()];
    const reserved = [...exportPathsFor(sel.slice(0, 1),
      ["2026/12/IMG.jpg"]).values()];
    const cur = sanitizeCatalogEntry({ hash: "hc", name: "a.jpg",
      notes: "new caption", updated: "2026-12-01T00:00:00Z" });
    state.catalog.set("hc", cur);
    const backup = { app: "arkpile", version: 5, entries: [
      { hash: "hc", name: "a.jpg", notes: "old caption",
        updated: "2026-10-01T00:00:00Z" },
      { hash: "hn", name: "b.jpg", notes: "fresh",
        updated: "2026-10-01T00:00:00Z" }], memories: [] };
    const plan = planCatalogImport(backup);
    const res = await importCatalogData(backup, {});
    const kept = state.catalog.get("hc").notes;
    const added = state.catalog.get("hn") && state.catalog.get("hn").notes;
    let versionErr = "";
    try { planCatalogImport({ app: "arkpile", version: 99, entries: [] }); }
    catch (e) { versionErr = e.message; }
    ${eligFn}
    const row = entry => ({ status: "staging", staging_key: "staging/x",
      archive_key: "", delete_marked: 0,
      entry_json: JSON.stringify(Object.assign(
        { people: ["PersonA"], faceChecked: true, burstGroup: "burst-a",
          burstReviewed: true }, entry)) });
    return { paths, reserved, plan: { fresh: plan.fresh,
        conflicts: plan.conflicts, unchanged: plan.unchanged },
      kept, added, keptCurrent: res.keptCurrent, versionErr,
      keeperEligible: promoteEligibility(row(
        { burstKeeper: true, fav: false })).eligible,
      favNonKeeper: promoteEligibility(row(
        { burstKeeper: false, fav: true })).eligible,
      legacyKeeper: promoteEligibility(row({ fav: true })).eligible };
  })()`);
  assert(new Set(out.paths).size === 3 &&
    out.paths[0].endsWith("IMG.jpg") && out.paths[2].endsWith("IMG-2-2.jpg"),
    "export paths " + JSON.stringify(out.paths));
  assert(out.reserved[0].endsWith("IMG-2.jpg"),
    "reserved destination " + JSON.stringify(out.reserved));
  assert(out.plan.fresh === 1 && out.plan.conflicts === 1 &&
    out.kept === "new caption" && out.added === "fresh" &&
    out.keptCurrent === 1, "restore conflict " + JSON.stringify(out));
  assert(/unsupported backup version/.test(out.versionErr),
    "version gate " + out.versionErr);
  assert(out.keeperEligible === true && out.favNonKeeper === false &&
    out.legacyKeeper === true, "burst eligibility " + JSON.stringify(out));
  return "3 distinct export paths, restore keeps newer, keeper≠fav server-side";
});

await test("G27 Increment2 conditional edits/delta/checkpoint/Memories", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const schema = readFileSync(join(HERE, "..", "schema.sql"), "utf8");
  for (const m of [/mergeItemEdit/, /WHERE hash=\? AND version=\?/,
      /change_seq>\? AND change_seq<=\?/, /deleted_memories/,
      /member_hashes TEXT DEFAULT/, /shared limit is 5000/])
    assert(m.test(worker), "increment2 worker missing: " + m);
  for (const m of [/pushDiff/, /changes: diff\.changes/, /await mergeItems/,
      /arkpile_memory_outbox/, /reconcileMemories/, /deleted_memory_ids/,
      /Legacy timestamp watermarks/])
    assert(m.test(shared), "increment2 shared missing: " + m);
  assert(/_version:\(r\._version/.test(index), "sanitize must preserve _version");
  assert(/member_hashes/.test(schema) && /deleted_memories/.test(schema) &&
    /change_seq/.test(schema), "fresh schema must carry increment2 columns");
  const mergeFn = worker.match(/function mergeItemEdit\(prev, incoming, body\) \{[\s\S]*?\n\}/)[0];
  const mergeItemEdit = eval("(" + mergeFn.replace("function mergeItemEdit", "function") + ")");
  const base = { people: ["PersonA"], peopleSource: "manual", fav: false, notes: "" };
  // Device 1 favourited (server now v2); device 2 captions from v1 base.
  const server = { ...base, fav: true };
  const incoming = { ...base, notes: "caption" };
  const merged = mergeItemEdit(server, incoming,
    { changes: { notes: "caption" }, base: { notes: "" } });
  assert(merged.entry.fav === true && merged.entry.notes === "caption" &&
    !merged.conflicts.length, "fav+caption must both survive " + JSON.stringify(merged));
  // Same-field conflict keeps server + reports.
  const conflict = mergeItemEdit({ ...base, notes: "theirs" },
    { ...base, notes: "mine" }, { changes: { notes: "mine" }, base: { notes: "" } });
  assert(conflict.entry.notes === "theirs" && conflict.conflicts.includes("notes"),
    "same-field conflict " + JSON.stringify(conflict));
  // People removal is an operation, not union: B removed, C added concurrently.
  const people = mergeItemEdit(
    { people: ["PersonA", "PersonB", "PersonC"], peopleSource: "manual" },
    { people: ["PersonA"], peopleSource: "manual" },
    { changes: { people: ["PersonA"], peopleSource: "manual" },
      base: { people: ["PersonA", "PersonB"], peopleSource: "manual" } });
  assert(JSON.stringify(people.entry.people) === JSON.stringify(["PersonA", "PersonC"]),
    "people ops " + JSON.stringify(people.entry.people));
  // Delta sequence pagination + fresh schema via sqlite3.
  const { execFileSync } = await import("node:child_process");
  const py = `
import sqlite3, pathlib
db = sqlite3.connect(":memory:")
db.executescript(pathlib.Path(${JSON.stringify(join(HERE, "..", "schema.sql"))}).read_text())
cols = {r[1] for r in db.execute("PRAGMA table_info(memories)")}
assert {"member_hashes","cover_focal","created","updated","updated_by","version"} <= cols, cols
for i in range(1, 503):
    db.execute("INSERT INTO items(hash,updated_at,change_seq) VALUES(?,?,?)",
               (f"h{i:04d}", "2026-12-31T00:00:00Z", i))
seen, since, until = [], 0, 501
while True:
    rows = db.execute("SELECT hash,change_seq FROM items WHERE change_seq>? AND change_seq<=? ORDER BY change_seq,hash LIMIT 501",
                      (since, until)).fetchall()
    page = rows[:500]; seen += [r[0] for r in page]
    if len(rows) <= 500: break
    since = page[-1][1]
assert len(seen) == 501 and seen[-1] == "h0501", (len(seen), seen[-1:])
print("sqlite-ok")`;
  const out = execFileSync("python3", ["-c", py], { encoding: "utf8" });
  assert(/sqlite-ok/.test(out), "sqlite delta/schema " + out);
  return "fav+caption survive, conflict reported, people ops, seq delta 501, fresh Memories schema";
});

await test("G28 Increment3 performance asset/indexes/idle poll", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  assert(!index.includes("data:application/javascript;base64"),
    "face library must not be embedded in initial HTML");
  assert(index.includes('FACE_LIB_URL="assets/face/face-api.js"'),
    "face library lazy same-origin asset");
  const asset = readFileSync(join(BUNDLE_DIR, "assets/face/face-api.js"));
  const { createHash } = await import("node:crypto");
  const sri = "sha384-" + createHash("sha384").update(asset).digest("base64");
  assert(index.includes('FACE_LIB_INTEGRITY="' + sri + '"'),
    "face asset SRI mismatch " + sri);
  assert(asset.length > 1000000 && index.length < 1400000,
    "asset/index sizes " + asset.length + "/" + index.length);
  for (const m of [/memoryIndex\(\)/, /searchHaystackCache/, /monthCounts/,
      /__arkpileTilesDelegated/, /zipPreflight/, /entry\.blob\); \/\* Blob part/])
    assert(m.test(index), "increment3 index missing: " + m);
  for (const m of [/fileHashes\.has/, /\/api\/sync-token/, /sync-idle/,
      /lastFullPullAt < 600000/, /pull\(false, true\)/])
    assert(m.test(shared), "increment3 shared missing: " + m);
  assert(!shared.includes("state.items.some(x => x.hash === h && x.file)"),
    "quadratic status scan must be gone");
  for (const m of [/async function syncToken/, /\/api\/sync-token/,
      /assets\/face\/face-api\.js/, /Delta pages skip the full-table total/,
      /total: wm \? \(wm\.n \|\| 0\) : null/,
      /Exact missing count is a full scan/])
    assert(m.test(worker), "increment3 worker missing: " + m);
  const zipFn = index.slice(index.indexOf("function zipPreflight"), index.indexOf("async function makeZipBlob"));
  const zipPreflight = eval("(" + zipFn.replace("function zipPreflight", "function") + ")");
  const ok = zipPreflight([{ path: "2026/12/a.jpg", blob: { size: 100 } },
    { path: "manifest.csv", blob: { size: 10 } }]);
  assert(ok.count === 2 && ok.payload === 110 && ok.total > 110,
    "zip preflight " + JSON.stringify(ok));
  let zipErr = "";
  try { zipPreflight([{ path: "big.mp4", blob: { size: 0xFFFFFFFF } }]); }
  catch (e) { zipErr = e.message; }
  assert(/too large/.test(zipErr), "zip preflight limit " + zipErr);
  const { execFileSync } = await import("node:child_process");
  const py = `
import sqlite3
db = sqlite3.connect(":memory:")
db.execute("CREATE TABLE items(hash TEXT PRIMARY KEY, change_seq INTEGER DEFAULT 0)")
db.execute("CREATE INDEX idx_items_change_seq ON items(change_seq,hash)")
for i in range(1, 5001): db.execute("INSERT INTO items VALUES(?,?)", (f"h{i}", i))
plan = " ".join(str(r) for r in db.execute(
  "EXPLAIN QUERY PLAN SELECT COALESCE(MAX(change_seq),0) FROM items"))
assert "idx_items_change_seq" in plan, plan
print("token-index-ok")`;
  const out = execFileSync("python3", ["-c", py], { encoding: "utf8" });
  assert(/token-index-ok/.test(out), "token query plan " + out);
  return "face asset split+SRI, indexes, idle token, zip preflight";
});

await test("G29 favourite toggle refreshes Library/Search/Memory tiles", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/function favouriteStateSignature\(\)/,
      /"\|fav="\+favouriteStateSignature\(\)/,
      /saveViewerRow\(row\);renderViewer\(\);refreshFavouriteSurfaces\(\);/,
      /window\.__arkpileRenderSearchResults=renderSearchResults/])
    assert(m.test(index), "favourite refresh missing: " + m);
  const out = await evaluate(`(() => {
    const hash = "golden-fav-tile-1";
    const row = sanitizeCatalogEntry({ hash, name: "favtile.jpg",
      date: "2026-12-20T00:00:00Z", people: ["Kid"], fav: true,
      burstGroup: "burst-golden-fav", burstReviewed: true,
      burstKeeper: true, status: "archived", faceChecked: true });
    state.catalog.set(hash, row);
    state.memories.set("golden-fav-memory", { id: "golden-fav-memory",
      name: "Golden Fav Memory", date: null, coverHash: "",
      coverFocal: null, memberHashes: [hash] });
    state.libFilters.clear(); state.selectMode = false;
    state.selectHashes.clear(); state.libView = { type: "photos" };
    document.querySelector("#lib-search").value = "";
    document.querySelector("#lib-month").value = "";
    document.querySelector("#search-input").value = "favtile";
    renderLibrary(true); window.__arkpileRenderSearchResults();
    const starIn = scope => !!document.querySelector(
      scope + ' [data-lib-open="' + hash + '"] .tile-fav');
    const favCount = () => Number(document.querySelector(
      '#lib-stats [data-stat-filter="__fav"] .v')?.dataset.count);
    const before = { sig: favouriteStateSignature(),
      library: starIn("#lib-list"), search: starIn("#search-results"),
      count: favCount() };
    openMemoryDetail("golden-fav-memory");
    before.memory = starIn("#lib-detail");
    /* Andrew's exact flow: open the photo, unfavourite in viewer. */
    openViewer([hash], hash);
    document.querySelector("#viewer-fav").click();
    const afterOff = { sig: favouriteStateSignature(),
      fav: state.catalog.get(hash).fav,
      keeper: state.catalog.get(hash).burstKeeper,
      viewerPressed: document.querySelector("#viewer-fav")
        ?.getAttribute("aria-pressed"),
      viewerText: document.querySelector("#viewer-fav")?.innerText || "",
      library: starIn("#lib-list"), search: starIn("#search-results"),
      memory: starIn("#lib-detail"), count: favCount(),
      memoryKeeperLabel: /burst keeper/.test(document.querySelector(
        '#lib-detail [data-lib-open="' + hash + '"]')?.textContent || ""),
      memoryAria: document.querySelector(
        '#lib-detail [data-lib-open="' + hash + '"]')
        ?.getAttribute("aria-label") || "" };
    closeViewer(); backToPhotos();
    afterOff.libraryAfterBack = starIn("#lib-list");
    /* And back on: star returns everywhere, keeper still separate. */
    openViewer([hash], hash);
    document.querySelector("#viewer-fav").click();
    const afterOn = { fav: state.catalog.get(hash).fav,
      keeper: state.catalog.get(hash).burstKeeper,
      library: starIn("#lib-list"), search: starIn("#search-results"),
      count: favCount() };
    closeViewer();
    state.catalog.delete(hash); state.memories.delete("golden-fav-memory");
    document.querySelector("#search-input").value = "";
    renderLibrary(true); window.__arkpileRenderSearchResults();
    return { before, afterOff, afterOn };
  })()`);
  assert(out.before.library && out.before.search && out.before.memory,
    "seeded favourite star missing somewhere: " + JSON.stringify(out.before));
  assert(out.afterOff.fav === false && out.afterOff.keeper === true,
    "unfavourite must not touch keeper: " + JSON.stringify(out.afterOff));
  assert(out.afterOff.sig !== out.before.sig,
    "favourite signature did not change: " + JSON.stringify(out));
  assert(!out.afterOff.library && !out.afterOff.search &&
    !out.afterOff.memory && !out.afterOff.libraryAfterBack,
    "stale star after unfavourite: " + JSON.stringify(out.afterOff));
  assert(out.afterOff.viewerPressed === "false" &&
    /☆\s*Favourite/.test(out.afterOff.viewerText),
    "viewer favourite button stale: " + JSON.stringify(out.afterOff));
  assert(out.afterOff.count === out.before.count - 1,
    "favourites count stale: " + JSON.stringify(out));
  assert(out.afterOff.memoryKeeperLabel &&
    !/, favourite/.test(out.afterOff.memoryAria),
    "keeper label/aria after unfavourite: " + JSON.stringify(out.afterOff));
  assert(out.afterOn.fav === true && out.afterOn.keeper === true &&
    out.afterOn.library && out.afterOn.search &&
    out.afterOn.count === out.before.count,
    "re-favourite did not restore star: " + JSON.stringify(out.afterOn));
  return "unfavourite clears Library/Search/Memory star same-tick, " +
    "re-favourite restores it, keeper untouched";
});



await test("G30 learned refs auto-sync + honest device-only copy", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const shared = readFileSync(join(BUNDLE_DIR, "api/shared.js"), "utf8");
  for (const m of [/updateRefThumb\(choice,res\.id,meta\.source,face\.box\)\.then/,
      /detail:\{person:choice,added:1,learned:true\}/,
      /enrolledN=n-learnedN/,
      /on this phone/])
    assert(m.test(index), "learned-ref index fix missing: " + m);
  for (const m of [/regenerateMissingRefThumbs/,
      /auto-tag confirmed by you/,
      /syncRefsInFlight/,
      /learned reference" \+\s*\n\s*\(phoneOnlyLearned === 1 \? " stays" : "s stay"\)/])
    assert(m.test(shared), "learned-ref shared fix missing: " + m);
  assert(!/couldn't sync \(no crop on this device — re-enrol to share\)/.test(shared),
    "old misleading skip copy still present");
  const out = await evaluate(`(async () => {
    setPeople(["Kid","Tot"]);
    const desc = v => Array.from({length:128}, () => v);
    const refs = loadRefs();
    refs.Kid = [
      {d:desc(0), name:"a.jpg", thumb:"data:image/jpeg;base64,x", src:"enrolled", id:"g30-e1", ts:1},
      {d:desc(0.5), name:"b.jpg", thumb:"data:image/jpeg;base64,x", src:"enrolled", id:"g30-e2", ts:2},
      {d:desc(-0.5), name:"c.jpg (tagged by you)", thumb:"", src:"learned", id:"g30-l1", ts:3},
    ];
    refs.Tot = [];
    saveRefs(refs); renderFaceRefs(); renderFaceSetup();
    const card = document.querySelector("#ref-0-count")?.innerText || "";
    /* Learning a new face must dispatch the sync event once its
       crop is made — no manual Faces tap needed. */
    const c = document.createElement("canvas"); c.width = 200; c.height = 200;
    const g = c.getContext("2d"); g.fillStyle = "#c96"; g.fillRect(0,0,200,200);
    const eventPromise = new Promise(res => {
      const h = e => { window.removeEventListener("arkpile:enrolled", h); res(e.detail); };
      window.addEventListener("arkpile:enrolled", h);
      setTimeout(() => res(null), 8000);
    });
    const face = {desc:desc(1), box:{x:0.3,y:0.3,w:0.3,h:0.3}, score:0.9, quality:0.9};
    const summary = applyFaceLearning(face, "Kid", true,
      {name:"d.jpg (tagged by you)", source:c.toDataURL("image/jpeg",0.8)}, null);
    const detail = await eventPromise;
    const after = loadRefs().Kid;
    return {card, summary, detail,
      learned: after.filter(r => r.src === "learned").length,
      newThumb: !!(after.find(r => r.id === face.learnedId) || {}).thumb};
  })()`);
  assert(/3 references · 2 enrolled · 1 learned/.test(out.card),
    "count split wrong: " + JSON.stringify(out));
  assert(/1 learned reference stays on this phone\./.test(out.card),
    "device-only copy wrong: " + JSON.stringify(out));
  assert(out.summary.learned && out.newThumb,
    "learned ref/crop missing: " + JSON.stringify(out));
  assert(out.detail && out.detail.learned === true && out.detail.person === "Kid",
    "learned ref did not dispatch auto-sync: " + JSON.stringify(out));
  return "counts split, honest copy, learned crop auto-syncs";
});


await test("G31 upload8 TDZ + partial persist: batch state with hashes, InvalidBlob materialize fallback", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  assert(/const batchState = stranded/.test(shared) &&
    !/const state = stranded/.test(shared),
    "batch-state variable still shadows app-global state (TDZ)");
  assert(/add-persist-materialized/.test(shared),
    "persist InvalidBlob materialize fallback missing");
  const fn = shared.match(
    /function updateBatchUploadState\(extra\) \{[\s\S]*?\n  \}\n  window\.__arkpileUpdateBatchUploadState/)[0]
    .replace(/\n  window\.__arkpileUpdateBatchUploadState$/, "");
  const block = shared.match(
    /\/\/ __arkpilePersistFirstStart([\s\S]*?)\/\/ __arkpilePersistFirstEnd/)[1];
  const mat = shared.match(
    /async function materializeFile\(file\) \{[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(async () => {
    /* Fresh empty pile, wave 1 landed 3, 42 refused (upload8):
       updateBatchUploadState must read app-global state.items
       without TDZ and report stranded honestly. */
    let lastBatchHashes = ["g31a", "g31b", "g31c"];
    let lastBatchRefused = 42;
    let batchStateUpdating = false;
    const uploadQueueRecords = new Map([["g31a", {}], ["g31b", {}]]);
    const knownRemote = new Set(["g31c"]);
    const savedItems = state.items, savedCatalog = state.catalog;
    state.items = [{hash: "g31a"}, {hash: "g31b"}, {hash: "g31c"}];
    state.catalog = new Map(state.items.map(x => [x.hash, x]));
    ${fn}
    let bs = null, err = "";
    try { bs = updateBatchUploadState({added: 3, selected: 100}); }
    catch (e) { err = String(e && e.message || e); }
    state.items = savedItems; state.catalog = savedCatalog;
    /* Partial persist: direct IDB put InvalidBlob for two files;
       one is JS-readable (materialize fallback saves it), one is
       dead both ways (refused, excluded). Others save direct. */
    const beacons = [];
    const beacon = (stage, detail) => beacons.push(stage + " " + (detail || ""));
    const setTask = () => {};
    const friendly = e => String(e && e.message || e);
    const materializedFiles = new WeakSet();
    ${mat}
    const enqueueUploadItems = async items =>
      ({queued: items.length, refused: 0});
    const realQ = window.__arkpileUploadQueue;
    const uploadQueueApi = () => ({
      put: async rec => {
        if (rec.blob && rec.blob.__g31orig)
          throw new DOMException("Failed to write blobs", "InvalidBlob");
        return realQ.put(rec);
      },
      get: k => realQ.get(k), delete: k => realQ.delete(k),
      getAll: () => realQ.getAll()});
    ${block}
    const mk = (name, dead) => {
      const f = new File([new Uint8Array([1, 2, 3, 4])], name,
        {type: "image/jpeg"});
      if (name.startsWith("invalid-")) f.__g31orig = true;
      if (dead) Object.defineProperty(f, "arrayBuffer", {value: async () => {
        throw new DOMException("provider read failed", "NotReadableError"); }});
      return f;
    };
    const files = [mk("good-0.jpg"), mk("invalid-readable.jpg"),
      mk("invalid-dead.jpg", true), mk("good-1.jpg")];
    const entries = await persistPickerFilesFirst(files);
    for (const e of entries)
      if (e.tempKey) await realQ.delete(e.tempKey);
    return {bs, err,
      persisted: entries.filter(e => e.tempKey).length,
      refused: entries.filter(e => e.refused).length,
      refusedIdx: entries.filter(e => e.refused).map(e => e.index),
      beacons};
  })()`);
  assert(!out.err && out.bs && out.bs.state === "stranded" &&
    out.bs.shared === 1 && out.bs.queued === 2 &&
    out.bs.stranded === 42 && out.bs.added === 3 && out.bs.total === 100,
    "batch state TDZ/counts: " + JSON.stringify(out));
  assert(out.persisted === 3 && out.refused === 1 &&
    JSON.stringify(out.refusedIdx) === JSON.stringify([2]) &&
    out.beacons.some(b => b.startsWith("add-persist-materialized idx=1")) &&
    out.beacons.some(b => b.startsWith("add-persist-fail idx=2")),
    "partial persist fallback: " + JSON.stringify(out));
  return "wave-1 batch state no TDZ (3 added, 42 stranded), " +
    "InvalidBlob readable saved via materialize, dead refused";
});


await test("G32 upload9 partial batch: live checked, stranded phase, forward persist", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/tryMaterializePersist\(entry, "final"\)/,
      /add-persist-materialize-fail/, /select the same photos again/,
      /batchStateUpdating/, /order=forward/, /nextIndex\+\+/])
    assert(m.test(shared), "upload9 shared fix missing: " + m);
  const persistBlock = shared.match(
    /\/\/ __arkpilePersistFirstStart([\s\S]*?)\/\/ __arkpilePersistFirstEnd/)[1];
  assert(!/catch \(e2\) \{\}/.test(persistBlock) &&
    /add-persist-materialize-fail/.test(persistBlock),
    "materialize failure must not be silent");
  const out = await evaluate(`(() => {
    const items = n => Array.from({length:n},(_,i)=>({hash:"g32-"+i}));
    const c = {total:46, preparing:0, needs:items(7), autoreview:items(39),
      autoTagged:items(39), burstGroups:items(10),
      burstGroupsLeft:items(10), duplicateGroupsUnresolved:[],
      uncheckedFull:items(10), gatedItems:[], preparingItems:[]};
    const up = {state:"stranded", added:46, shared:46, checked:46,
      queued:0, stranded:54, refused:54, total:100};
    const m = window.__arkpileBatchProgressModel(c, 4000000,
      {up, addBusy:false, uploading:false, faceBusy:false});
    /* Live refresh: no opts.up -> model must call the shared
       updater before reading checked (stuck-16 regression). */
    let refreshed = 0;
    const savedUp = window.__arkpileBatchUploadState;
    const savedFn = window.__arkpileUpdateBatchUploadState;
    window.__arkpileBatchUploadState = {...up, checked:16};
    window.__arkpileUpdateBatchUploadState = () => {
      refreshed++;
      window.__arkpileBatchUploadState = {...up, checked:46};
      return window.__arkpileBatchUploadState;
    };
    const live = window.__arkpileBatchProgressModel(c, 4001000,
      {addBusy:false, uploading:false, faceBusy:false});
    window.__arkpileBatchUploadState = savedUp;
    window.__arkpileUpdateBatchUploadState = savedFn;
    return {m, live, refreshed};
  })()`);
  assert(out.m.phase === "stranded" &&
    out.m.title === "Some items need re-adding" &&
    out.m.stages[0].count === "46 of 46 added" &&
    out.m.stages[1].count === "46 of 46 checked" &&
    out.m.stages[1].state === "done" &&
    out.m.stages[2].count === "39 tagged · 7 need check" &&
    /select the same photos again/.test(out.m.sentence),
    "partial-batch model: " + JSON.stringify(out.m));
  assert(out.refreshed >= 1 && out.live.checked === 46 &&
    out.live.stages[1].count === "46 of 46 checked",
    "checked not refreshed live: " + JSON.stringify(out));
  return "46/100 stranded phase, Finding faces 46/46 live, " +
    "forward-order persist + honest materialize beacons";
});

await test("G33 upload10 stranded-but-checking: live animation, truthful stages", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/\.bs-stage-bar\{display:block/, /@keyframes bsDot/,
      /@keyframes bsShimmer/, /\.batch-surface\.is-live \.bs-icon/,
      /scroll-margin-top:88px/, /bs-dots/])
    assert(m.test(index), "upload10 animation CSS missing: " + m);
  const out = await evaluate(`(() => {
    const items = n => Array.from({length:n},(_,i)=>({hash:"g33-"+i}));
    const c = {total:93, preparing:5, needs:items(11),
      autoreview:items(87), autoTagged:items(87),
      burstGroups:items(20), burstGroupsLeft:items(20),
      duplicateGroupsUnresolved:[], uncheckedFull:items(5),
      gatedItems:[], preparingItems:[]};
    const up = {state:"stranded", added:98, shared:98, checked:93,
      queued:0, stranded:2, refused:2, total:100};
    const m = window.__arkpileBatchProgressModel(c, 5000000,
      {up, addBusy:false, uploading:false, faceBusy:true});
    const html = window.__arkpileBatchSurfaceHTML(c,
      {up, addBusy:false, uploading:false, faceBusy:true});
    const host = document.createElement("div");
    host.innerHTML = html; document.body.appendChild(host);
    const bar = host.querySelector(".bs-stages li.active .bs-stage-bar");
    const barH = bar ? bar.getBoundingClientRect().height : 0;
    const dotAnim = (() => { const d = host.querySelector(".bs-dots i");
      return d ? getComputedStyle(d).animationName : ""; })();
    host.remove();
    return {m, html, barH, dotAnim};
  })()`);
  assert(out.m.phase === "stranded" && out.m.live === true &&
    /^Working/.test(out.m.heartbeat) &&
    /not stuck/.test(out.m.guidanceText),
    "stranded+checking must read live: " + JSON.stringify(out.m));
  assert(out.m.stages[0].state === "done" &&
    out.m.stages[1].state === "active" &&
    out.m.stages[1].count === "93 of 98 checked",
    "upload ticks, finding active: " + JSON.stringify(out.m.stages));
  assert(/is-live/.test(out.html) && /bs-pulse/.test(out.html) &&
    /bs-dots/.test(out.html) && !/•••/.test(out.html),
    "surface must animate, no static ellipsis");
  assert(out.barH >= 5, "stage bar must be visible, height " + out.barH);
  assert(/bsDot/.test(out.dotAnim),
    "active dots must animate, got " + out.dotAnim);
  return "98/100 stranded+checking: live pulse, animated dots/bars, upload ticked";
});

await test("G34 upload11 cliff: forward persist, guided re-selection merge", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/order=forward/, /nextIndex\+\+/,
      /__arkpileRepickPlan/, /add-repick-round/, /add-repick-pending/,
      /select the same photos again/, /allRows\.slice\(i, i \+ 25\)/,
      /if \(!addBatchProcessing\) pull\(false\)/])
    assert(m.test(shared), "upload11 fix missing: " + m);
  assert(!/order=reverse|nextIndex--/.test(shared),
    "reverse persist must stay reverted");
  const out = await evaluate(`(() => {
    const meta = i => ({name:"IMG_"+i+".jpg", size:3000000+i,
      type:"image/jpeg", lastModified:1700000000000+i});
    const refused = Array.from({length:69},(_,i)=>meta(i));
    const same100 = Array.from({length:100},(_,i)=>meta(i));
    const plan = window.__arkpileRepickPlan(refused, same100);
    const unrelated = window.__arkpileRepickPlan(refused,
      Array.from({length:10},(_,i)=>({name:"X"+i+".jpg",size:1,
        type:"image/jpeg",lastModified:1})));
    const dupMeta = [meta(1), meta(1)];
    const dupPlan = window.__arkpileRepickPlan(dupMeta,
      [meta(1), meta(1), meta(1)]);
    return {plan, unrelated, dupPlan};
  })()`);
  assert(out.plan.isRepick && out.plan.matched.length === 69 &&
    out.plan.unmatched.length === 31,
    "re-pick keeps only missing 69: " + JSON.stringify(out.plan));
  assert(!out.unrelated.isRepick && out.unrelated.matched.length === 0,
    "unrelated selection must not hijack batch");
  assert(out.dupPlan.matched.length === 2,
    "duplicate metadata counts respected");
  return "forward persist restored; re-select same 100 keeps 69 missing, unrelated untouched";
});

await test("G35 alignment audit: nested inset, hidden, Promote dedupe", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/--gutter:16px;--card-pad:16px/, /\[hidden\]\{display:none!important\}/,
      /details>p\{padding:0 var\(--card-pad\)/,
      /arkpile-shared-mode #export-summary/,
      /viewer-media:has\(\.video-readd\) \.show-original-btn/])
    assert(m.test(index), "alignment token layer missing: " + m);
  assert(/promote-actions/.test(shared) && /details-body/.test(shared),
    "shared Promote markup must use token classes");
  const out = await evaluate(`(() => {
    document.documentElement.classList.add("arkpile-shared-mode");
    const host = document.querySelector("#shared-promote");
    host.innerHTML = '<div class="shared-promote-card"><h3>Promote to Glacier archive</h3>' +
      '<p class="small muted shared-promote-counts">0 ready · 88 unreviewed</p>' +
      '<details open><summary>How Promote works</summary>' +
      '<p class="details-body">Reviewed only.</p></details>' +
      '<div class="promote-actions"><button class="btn primary">Promote 0 ready items</button>' +
      '<button class="btn">Write manifest</button></div></div>';
    document.querySelector('[data-nav="sort"]').click(); gotoStep("export"); renderExport();
    const card = host.querySelector(".shared-promote-card");
    const det = host.querySelector("details");
    const body = host.querySelector(".details-body");
    const cs = getComputedStyle(card);
    const textEdge = card.getBoundingClientRect().left + parseFloat(cs.paddingLeft);
    const r = {
      cardL: Math.round(card.getBoundingClientRect().left),
      detL: Math.round(det.getBoundingClientRect().left),
      textEdge: Math.round(textEdge),
      bodyPadL: getComputedStyle(body).paddingLeft,
      summaryPadL: getComputedStyle(host.querySelector("summary")).paddingLeft,
      summaryHidden: getComputedStyle(document.querySelector("#export-summary")).display,
      statsHidden: getComputedStyle(document.querySelector("#export-stats")).display,
      readyEmpty: document.querySelector("#ready-pile").innerHTML === "",
      peopleHidden: (() => { const c = document.querySelector("#people-setup-card");
        c.hidden = true; return getComputedStyle(c).display === "none"; })(),
      btnH: Math.round(host.querySelector(".btn.primary").getBoundingClientRect().height),
    };
    host.innerHTML = "";
    document.documentElement.classList.remove("arkpile-shared-mode");
    return r;
  })()`);
  assert(out.cardL === 16, "card gutter " + JSON.stringify(out));
  assert(Math.abs(out.detL - out.textEdge) <= 1,
    "nested details must share card text edge: " + JSON.stringify(out));
  assert(out.bodyPadL === "16px" && out.summaryPadL === "16px",
    "disclosure body/summary padding: " + JSON.stringify(out));
  assert(out.summaryHidden === "none" && out.statsHidden === "none" && out.readyEmpty,
    "shared Promote counts stated once: " + JSON.stringify(out));
  assert(out.peopleHidden, "[hidden] must beat component display");
  assert(out.btnH >= 52, "primary button height " + out.btnH);
  return "gutter 16, nested edge aligned, counts once, hidden honoured";
});


await test("G36 push serialize: no self-conflicts on rapid edits", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/const pushInFlight = new Map\(\)/,
      /prior\.catch\(\(\) => \{\}\)\.then\(runOnce\)/,
      /pushInFlight\.set\(entry\.hash, task\)/,
      /Promise\.allSettled\(inFlight\)/])
    assert(m.test(shared), "push serialization missing: " + m);
  return "per-item push chain; diff computed after previous ack";
});

await test("G37 face push outbox: boxes/faceChecked survive conflict+reload", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/arkpile_push_outbox_v1/, /push-outbox-replay/,
      /outboxChangedFields\(ob\)/,
      /for \(const f of out\.conflicts\)/])
    assert(m.test(shared), "push outbox missing: " + m);
  assert(!/^\s*Object\.assign\(entry, clean\);/m.test(shared),
    "conflict must not whole-entry assign over local boxes");
  for (const m of [/field === "faceBoxes"/, /normalizeFaceBoxes/,
      /checked-with-boxes beats stale false/,
      /rank\(f\) >= rank\(old\)/])
    assert(m.test(worker), "worker faceBoxes union missing: " + m);
  for (const m of [/if\(manual\)materializeItems\(pileUniverse\(\)\.filter\(x=>faceUnchecked\(x\)\|\|needsCheck\(x\)\)\)/,
      /if\(manual&&needsRerun\(item\)\)state\.faceCache\.delete/])
    assert(m.test(index), "manual check coverage missing: " + m);
  return "outbox+replay, union boxes, manual materialises unchecked";
});

await test("G38 server unchecked reconcile: manual check sees divergence", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  assert(/\/api\/items\/unchecked/.test(worker), "worker unchecked endpoint missing");
  assert(/__arkpileReconcileServerUnchecked/.test(shared), "shared reconcile bridge missing");
  assert(/if\(manual&&window\.__arkpileReconcileServerUnchecked\)/.test(index),
    "manual check must reconcile server unchecked before targets");
  return "endpoint + bridge + manual-check hook";
});


await test("G39 server unchecked forced targets + lean phone-only ref", async () => {
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  assert(/arkpile-source-build/.test(index) && /sourceBuildOk/.test(worker),
    "source-build cache marker missing");
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  assert(!/crop is gone|crop gone|works only on this phone|shareable replacement/.test(index + shared),
    "alarming phone-only ref copy still present in card or sync banner");
  const out = await evaluate(`(async () => {
    setPeople(["Kid","Tot","Pip","Jo"]);
    const desc = new Array(128).fill(0.01);
    const thumb = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const refs = loadRefs();
    refs.Kid = Array.from({length:27}, (_,i)=>({d:desc,name:"enrolled"+i,thumb,src:"enrolled",id:"g39e"+i,ts:i}));
    refs.Kid.push({d:desc,name:"learned-phone-only",thumb:"",src:"learned",id:"g39l",ts:99});
    saveRefs(refs);
    const savedItems = state.items, savedCatalog = state.catalog;
    state.items = []; state.catalog = new Map();
    const serverHashes = [];
    for (let i=0;i<101;i++) {
      const hash = "g39-" + String(i).padStart(3,"0");
      if (i<4) serverHashes.push(hash);
      const row = sanitizeCatalogEntry({hash, name:"g39-"+i+".jpg",
        date:"2027-01-01T00:00:00Z", people:["Kid"], status:"staging",
        faceChecked:true, autoReviewed:true});
      state.catalog.set(hash,row);
      state.previews.set(hash, thumb);
    }
    const localUnchecked = pileUniverse().filter(faceUnchecked).length;
    let detectCalls = 0;
    loadFaceLib = async () => window.faceapi;
    detectFacesIn = async () => { detectCalls++;
      return {faces:[desc], normBoxes:[{x:.2,y:.2,w:.3,h:.3}],
        scores:[.99], qualities:[.9]}; };
    /* Merge-skip simulation: bridge returns hashes but local rows
       still claim checked (pending/outbox protection). */
    window.__arkpileReconcileServerUnchecked = async () => serverHashes.slice();
    window.__goldenBeacons.length = 0;
    state.faceEnabled = true; state.autoTag = true; state.faceBusy = false;
    gotoStep("add"); renderFaceRefs(); renderFaceSetup();
    await analyseBatch(true);
    const status = document.querySelector("#face-status")?.innerText || "";
    const card = document.querySelector("#ref-0-count")?.innerText || "";
    const note = document.querySelector(".ref-device-only");
    const noteStyle = note ? getComputedStyle(note) : null;
    const result = {localUnchecked, catalog:state.catalog.size,
      items:state.items.length, detectCalls, status, card,
      noteText:note?.innerText||"", noteWeight:noteStyle?.fontWeight||"",
      noteColor:noteStyle?.color||"",
      beacons:window.__goldenBeacons.slice()};
    state.items = savedItems; state.catalog = savedCatalog;
    return result;
  })()`);
  assert(out.localUnchecked === 0 && out.catalog === 101,
    "seed divergence wrong: " + JSON.stringify(out));
  assert(out.items === 4 && out.detectCalls === 4,
    "server unchecked not forced to targets: " + JSON.stringify(out));
  assert(out.beacons.some(b => /server-unchecked-targets server=4 materialised=4/.test(b)),
    "targets beacon missing: " + JSON.stringify(out.beacons));
  assert(out.beacons.some(b => /face-check manual=true targets=4/.test(b)),
    "face-check targets!=4: " + JSON.stringify(out.beacons));
  assert(!/add photos first/i.test(out.status),
    "wrong empty copy with 101 shared: " + out.status);
  assert(out.noteText === "1 learned reference stays on this phone.Remove",
    "phone-only note not lean one-liner + Remove: " + JSON.stringify(out.card));
  assert(out.noteWeight === "400",
    "phone-only note still bold: " + out.noteWeight + " " + out.noteColor);
  await evaluate(`(() => {
    const card = document.querySelector(".ref-box");
    const overlay = document.createElement("div");
    overlay.id = "g39-shot";
    overlay.style.cssText = "position:fixed;inset:0;z-index:99999;background:#f7f2e7;padding:18px;overflow:hidden";
    if (card) overlay.appendChild(card.cloneNode(true));
    document.body.appendChild(overlay);
  })()`);
  await new Promise(r => setTimeout(r, 600));
  const shotDir = join(HERE, "screenshots");
  mkdirSync(shotDir, {recursive:true});
  const shot = await page("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(shotDir, "phone-only-ref-v14639.png"),
    Buffer.from(shot.result.data, "base64"));
  return "local0/server4 -> targets4 detect4, note='" + out.noteText +
    "' weight=" + out.noteWeight + ", screenshot saved";
});

await test("G41 remove phone-only learned reference local-only", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  assert(/removedLocalIds\.has\(r\.id\)/.test(shared) &&
    /__arkpileRemovedLocalRefIds/.test(shared),
    "sync resurrection/adoption tombstone filter missing");
  const out = await evaluate(`(async () => {
    setPeople(["Kid","Tot","Pip","Jo"]);
    localStorage.removeItem("fps_removed_local_refs_v1");
    const thumb = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const refs = loadRefs();
    PEOPLE.forEach(person => refs[person] = []);
    refs.Kid = Array.from({length:22}, (_,i)=>({
      d:new Array(128).fill(0.01+i*0.0005),name:"enrolled"+i,thumb,
      src:"enrolled",id:"g41e"+i,ts:i}));
    for (let i=0;i<8;i++) refs.Kid.push({
      d:new Array(128).fill(0.03+i*0.0005),name:"learned"+i,thumb,
      src:"learned",id:"g41l"+i,ts:30+i});
    const phoneDesc = new Array(128).fill(0); phoneDesc[0] = 1;
    refs.Kid.push({d:phoneDesc,name:"learned-phone-only",thumb:"",
      src:"learned",id:"g41-phone",ts:99});
    saveRefs(refs);
    window.__g41ServerDeletes = 0;
    window.__arkpileDeleteRefs = async () => { window.__g41ServerDeletes++; };
    state.enrolBusy = false; state.faceBusy = false;
    gotoStep("add"); renderFaceRefs(); renderFaceSetup();
    const cardBefore = document.querySelector("#ref-0-count")?.innerText || "";
    const removeBtn = document.querySelector("[data-remove-phone-ref].ref-remove-btn");
    const tile = document.querySelector("button[data-remove-phone-ref].ref-thumb");
    const before = {count:loadRefs().Kid.length, card:cardBefore,
      hasRemove:!!removeBtn, hasTile:!!tile,
      tileLabel:tile?.getAttribute("aria-label") || ""};
    const overlay = document.createElement("div");
    overlay.id = "g41-shot";
    overlay.style.cssText = "position:fixed;inset:0;z-index:99999;background:#f7f2e7;padding:18px;overflow:hidden";
    const card = document.querySelector(".ref-box");
    if (card) overlay.appendChild(card.cloneNode(true));
    document.body.appendChild(overlay);
    await new Promise(r => setTimeout(r, 500));
    window.__g41Before = before;
    return before;
  })()`);
  assert(out.count === 31 && out.hasRemove && out.hasTile,
    "seed/remove affordance wrong: " + JSON.stringify(out));
  assert(/31 references/.test(out.card) && /22 enrolled/.test(out.card) &&
    /9 learned/.test(out.card) && /1 learned reference stays on this phone\./.test(out.card),
    "before card wrong: " + out.card);
  const shotDir = join(HERE, "screenshots");
  mkdirSync(shotDir, {recursive:true});
  const shot = await page("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(shotDir, "phone-only-ref-remove-v14642.png"),
    Buffer.from(shot.result.data, "base64"));
  const after = await evaluate(`(async () => {
    document.querySelector("#g41-shot")?.remove();
    const first = document.querySelector("[data-remove-phone-ref].ref-remove-btn");
    first.click();
    const armedCount = loadRefs().Kid.length;
    const armedText = document.querySelector("[data-remove-phone-ref].ref-remove-btn")?.innerText || "";
    document.querySelector("[data-remove-phone-ref].ref-remove-btn").click();
    const countAfter = loadRefs().Kid.length;
    const cardAfter = document.querySelector("#ref-0-count")?.innerText || "";
    const persisted = JSON.parse(localStorage.getItem("fps_face_refs_v1") || "{}");
    const tombstones = JSON.parse(localStorage.getItem("fps_removed_local_refs_v1") || "[]");
    refsCache = null;
    const reloaded = loadRefs().Kid.length;
    renderFaceSetup();
    const phoneDesc = new Array(128).fill(0); phoneDesc[0] = 1;
    const relearn = learnFromFace("Kid", phoneDesc,
      {name:"again",thumb:"",box:{w:.2,h:.2},score:.9,quality:.9});
    return {armedCount, armedText, countAfter, cardAfter,
      persistedCount:(persisted.Kid || []).length,
      persistedHasPhone:(persisted.Kid || []).some(r => r.id === "g41-phone"),
      tombstoneIds:tombstones.map(x => x.id),
      helperHas:window.__arkpileRemovedLocalRefIds().has("g41-phone"),
      reloaded, relearn, finalCount:loadRefs().Kid.length,
      serverDeletes:window.__g41ServerDeletes,
      noteGone:!document.querySelector("#face-refs [data-remove-phone-ref]")};
  })()`);
  assert(after.armedCount === 31 && /Tap again to remove/.test(after.armedText),
    "first tap must only arm confirmation: " + JSON.stringify(after));
  assert(after.countAfter === 30 && after.persistedCount === 30 &&
    !after.persistedHasPhone && after.reloaded === 30,
    "removal not persisted 31->30: " + JSON.stringify(after));
  assert(/30 references/.test(after.cardAfter) && /22 enrolled/.test(after.cardAfter) &&
    /8 learned/.test(after.cardAfter) && !/stays on this phone/.test(after.cardAfter) &&
    after.noteGone, "after card wrong: " + JSON.stringify(after));
  assert(after.tombstoneIds.includes("g41-phone") && after.helperHas,
    "local tombstone missing: " + JSON.stringify(after));
  assert(after.serverDeletes === 0,
    "local removal called server delete: " + JSON.stringify(after));
  assert(after.relearn.learned === false && after.finalCount === 30,
    "exact descriptor relearned after removal: " + JSON.stringify(after));
  return "31->30 persisted, confirm armed first, tombstone+no relearn, screenshot saved";
});

await test("G42 video face retry: cached failure re-extracts", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/arkpileFrameVideo/, /sourceKind==="local"\?stream:local/,
      /face-check-video/, /cached failure must never replay/])
    assert(m.test(index), "video retry fix missing: " + m);
  assert(!/if\(manual&&state\.faceCache\.has\(item\.hash\)&&state\.faceCache\.get\(item\.hash\)\.failed\)/
      .test(index), "failed cache still manual-only clear");
  const out = await evaluate(`(async () => {
    setPeople(["Kid","Tot","Pip","Jo"]);
    const desc = new Array(128).fill(0.01);
    const thumb = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const refs = loadRefs();
    PEOPLE.forEach(person => refs[person] = []);
    refs.Kid = Array.from({length:10}, (_,i)=>({d:desc,name:"e"+i,thumb,
      src:"enrolled",id:"g42e"+i,ts:i}));
    saveRefs(refs);
    const savedItems = state.items, savedCatalog = state.catalog;
    const hash = "g42video".padEnd(64,"0");
    const item = {id:"g42",hash,name:"g42.mov",size:8*1048576,
      type:"video/quicktime",isVideo:true,isHeic:false,
      date:new Date(),dateSource:"file date",url:"blob:g42",
      people:[],autoPeople:[],peopleSource:"",noPeople:false,
      legacyFamily:false,fav:false,del:false,burstKeeper:false,keeper:0,
      notes:"",burstGroup:"",burstReviewed:null,faceChecked:false,
      faceCheckFailed:true,videoCheckError:"decode",dismissedFaces:[],
      duration:null,posterTime:null,videoFrames:null,selectedFrameIdx:0,
      posterFrameIdx:0,keyframeThumb:"",videoUncertainCount:0,
      faceResults:null,suggestedPeople:[],suggestionNote:""};
    state.items = [item]; state.catalog = new Map();
    state.videos.set(hash,"blob:g42"); state.storedVideos.add(hash);
    state.faceCache.set(hash,{video:true,failed:true,frames:[],error:"decode"});
    const q = {}; q[hash] = {attempts:3,nextAt:0,queuedAt:Date.now(),
      reason:"auto",lastKind:"failed"};
    localStorage.setItem("arkpile_face_queue_v1",JSON.stringify(q));
    let extractCalls = 0;
    loadFaceLib = async () => window.faceapi;
    extractVideoFrames = async () => { extractCalls++;
      const canvas = document.createElement("canvas");
      canvas.width = 64; canvas.height = 64;
      return {duration:4,sourceKind:"local",
        frames:[{time:1,canvas,thumb,faces:[]}]}; };
    detectFacesInCanvas = async () => ({faces:[desc],
      normBoxes:[{x:.2,y:.2,w:.3,h:.3}],scores:[.99],qualities:[.9]});
    window.__goldenBeacons.length = 0;
    state.faceEnabled = true; state.autoTag = true; state.faceBusy = false;
    await analyseBatch(false);
    const queueAfter = JSON.parse(localStorage.getItem("arkpile_face_queue_v1")||"{}");
    const result = {extractCalls,faceChecked:item.faceChecked,
      failed:item.faceCheckFailed,people:peopleOf(item),
      queued:!!queueAfter[hash],
      beacons:window.__goldenBeacons.slice()};
    state.items = savedItems; state.catalog = savedCatalog;
    state.videos.delete(hash); state.storedVideos.delete(hash);
    return result;
  })()`);
  assert(out.extractCalls === 1,
    "cached failure replayed instead of re-extracting: " + JSON.stringify(out));
  assert(out.faceChecked && !out.failed && out.people.includes("Kid") && !out.queued,
    "video not settled/auto-tagged/queue-cleared: " + JSON.stringify(out));
  assert(out.beacons.some(b => /face-check-video .*frames=1 faces=1 failed=false/.test(b)),
    "video beacon missing: " + JSON.stringify(out.beacons));
  return "cached-failed -> re-extract1, auto-tagged, queue cleared";
});

await test("G43 iOS refresh/update path", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/id="sh-refresh"[^>]*>Refresh app</,
      /refreshApp\(true\)/, /checkForUpdate\("foreground"\)/,
      /checkForUpdate\("pageshow"\)/, /checkForUpdate\("focus"\)/,
      /arkpile_auto_update_/, /appBusyForUpdate/,
      /caches\.delete\(k\)/, /r\.unregister\(\)/,
      /location\.replace\("\/\?r=" \+ Date\.now\(\)\)/,
      /Update to " \+ label/])
    assert(m.test(shared), "refresh path missing: " + m);
  assert(!/swipe the app away and reopen/.test(shared),
    "old swipe-away update copy remains");
  const refreshFn = shared.slice(shared.indexOf("async function refreshApp"),
    shared.indexOf("async function checkForUpdate"));
  assert(!/localStorage\.clear|indexedDB\.deleteDatabase|document\.cookie/.test(refreshFn),
    "refresh must preserve local data/session");
  assert(/APP_VERSION = "1\.46\.47"/.test(worker) &&
    /APP_BUILD = "20270102\.animation-polish"/.test(worker) &&
    /arkpile-source-build" content="20270102\.animation-polish"/.test(index),
    "version/build/source marker mismatch");
  return "Refresh app in shared menu, foreground check, idle-only auto-reload, data preserved";
});


await test("G44 counts reconcile: signature merge, full-pull heal, burst ready", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  const worker = readFileSync(join(HERE, "..", "worker.js"), "utf8");
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  for (const m of [/arkpile_counts_reconcile_v2/, /counts-reconcile-full-pull/,
      /pushSignature\(prev\) !== pushSignature\(clean\)/,
      /queuePush\(state\.catalog\.get\(ob\.entry\.hash\)/,
      /function queuePush\(entry, force\)/])
    assert(m.test(shared), "counts reconcile missing: " + m);
  const mergeFn = shared.slice(shared.indexOf("async function mergeItems"),
    shared.indexOf("let bootPrefetch"));
  assert(!/prev\.updated !== clean\.updated/.test(mergeFn),
    "merge must not key change detection on entry.updated alone");
  assert(/Provenance follows an accepted people change/.test(worker),
    "auto-tag provenance must follow people (video invisible in Review)");
  for (const m of [/updated: row\.updated_at \|\| entry\.updated/,
      /entry\.updated = nowISO\(\);/,
      /function burstGroupReviewedMap/,
      /wholeGroupReviewed/])
    assert(m.test(worker), "worker counts fix missing: " + m);
  for (const m of [/also in Bursts/, /also need review/,
      /piles overlap, so their counts don't add up/])
    assert(m.test(index), "overlap label missing: " + m);
  const eligFn = worker.match(/function burstGroupReviewedMap[\s\S]*?\n\}\nfunction promoteEligibility[\s\S]*?\n\}/)[0];
  const out = await evaluate(`(() => {
    ${eligFn}
    const row = (hash, entry) => ({ hash, status: "staging",
      staging_key: "staging/x", archive_key: "", delete_marked: 0,
      entry_json: JSON.stringify(Object.assign(
        { people: ["PersonA"], autoPeople: ["PersonA"],
          peopleSource: "manual", autoReviewed: true, faceChecked: true,
          burstGroup: "burst-g44", burstKeeper: false }, entry)) });
    const mates = [row("a", { burstReviewed: true }),
      row("b", { burstReviewed: false }), row("c", { burstReviewed: false })];
    const map = burstGroupReviewedMap(mates);
    const loneReviewed = promoteEligibility(mates[0],
      map.get("burst-g44") === true);
    const reviewedMates = mates.map(r => row(r.hash, { burstReviewed: true }));
    const map2 = burstGroupReviewedMap(reviewedMates);
    const groupReject = promoteEligibility(reviewedMates[0],
      map2.get("burst-g44") === true);
    const keeper = promoteEligibility(
      row("k", { burstReviewed: true, burstKeeper: true }), true);
    return { groupReviewed: map.get("burst-g44"),
      loneEligible: loneReviewed.eligible, loneReasons: loneReviewed.reasons,
      rejectEligible: groupReject.eligible, rejectReasons: groupReject.reasons,
      keeperEligible: keeper.eligible };
  })()`);
  assert(out.groupReviewed === false && out.loneEligible === true,
    "lone burstReviewed item must stay ready (client parity): " + JSON.stringify(out));
  assert(out.rejectEligible === false &&
    out.rejectReasons.includes("burst reject") && out.keeperEligible === true,
    "whole-group reject/keeper wrong: " + JSON.stringify(out));
  /* Seeded Sort screenshot at the exact live shape (2 Jan):
     103 items, 68 auto-review (53 also in bursts, incl. the
     repaired video), 21 burst groups / 80 shots, badge 95
     unique, ready 34, needs 0. */
  const shotOut = await evaluate(`(() => {
    setPeople(["Kid","Tot","Pip","Jo"]);
    const savedItems = state.items, savedCatalog = state.catalog;
    state.items = []; state.catalog = new Map();
    const groupSizes = [3,3,3,3,3,3,3,2,2,2,2,2,2,6,6,7,7,4,4,5,8];
    let i = 0;
    const add = (auto, burstGroup, status) => {
      const hash = "g44-" + String(i).padStart(3, "0"); i++;
      state.catalog.set(hash, sanitizeCatalogEntry({hash,
        name: "g44-" + i + ".jpg", date: "2027-01-01T00:00:00Z",
        people: ["Kid"], autoPeople: ["Kid"],
        peopleSource: auto ? "auto" : "manual",
        autoReviewed: !auto, faceChecked: true,
        burstGroup: burstGroup || "", burstReviewed: burstGroup ? false : null,
        status: status || "staging"}));
    };
    let burstAutoLeft = 53;
    groupSizes.forEach((n, gi) => {
      for (let k = 0; k < n; k++) {
        const auto = burstAutoLeft > 0; if (auto) burstAutoLeft--;
        add(auto, "burst-g44-" + gi);
      }
    });
    for (let k = 0; k < 15; k++) add(true, "");
    for (let k = 0; k < 7; k++) add(false, "");
    add(false, "", "archived");
    const c = pileCounts();
    document.querySelectorAll("#g39-shot,#g41-shot,.toast,#toast").forEach(el => el.remove());
    document.querySelectorAll(".screen").forEach(el =>
      el.classList.toggle("hidden", el.id !== "view-sort"));
    document.querySelector("#panel-piles")?.classList.remove("hidden");
    gotoStep("piles"); renderPiles();
    const text = document.querySelector("#panel-piles")?.innerText || "";
    const badge = document.querySelector("#nav-sort-badge")?.textContent || "";
    const result = {total: c.total, needs: c.needs.length,
      autoreview: c.autoreview.length, burstGroups: c.burstGroupsLeft.length,
      burstShots: c.bursts.length, ready: c.ready.length,
      checks: checksTotal(c), badge, text};
    window.__g44Restore = () => { state.items = savedItems;
      state.catalog = savedCatalog; };
    return result;
  })()`);
  assert(shotOut.total === 103 && shotOut.needs === 0 &&
    shotOut.autoreview === 68 && shotOut.burstGroups === 21 &&
    shotOut.burstShots === 80 && shotOut.ready === 34 &&
    shotOut.checks === 95 && shotOut.badge === "95",
    "seeded counts wrong: " + JSON.stringify(shotOut));
  assert(/53 also in Bursts/.test(shotOut.text) &&
    /53 also need review/.test(shotOut.text) &&
    /95 items need a check/.test(shotOut.text) &&
    /piles overlap/.test(shotOut.text),
    "overlap labels missing from Sort: " + shotOut.text.slice(0, 600));
  await new Promise(r => setTimeout(r, 600));
  const shotDir = join(HERE, "screenshots");
  mkdirSync(shotDir, {recursive:true});
  const shot = await page("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(shotDir, "counts-reconcile-v14645.png"),
    Buffer.from(shot.result.data, "base64"));
  await evaluate(`window.__g44Restore && window.__g44Restore()`);
  return "68 review + 80 burst shots - 53 overlap = 95 badge, ready34, screenshot saved";
});


await test("G45 stale outbox must not merge-skip reviewed row", async () => {
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  /* 2 Jan 09:45 screenshot, mid-sync v1.46.45: Review 69 /
     overlap 54 / badge 95 vs server 68 / 53 / 95. Full pull had
     changed=15 = 14 of the other phone's 15 reviews + repaired video; the
     15th review was merge-skipped by one of 5 stale outbox entries
     replayed every boot, and no-op pushes never cleared it. */
  for (const m of [/arkpile_counts_reconcile_v2/,
      /function outboxChangedFields/,
      /push-outbox-stale-cleared/,
      /for \(const f of changedFields\) clean\[f\] = ob\.entry\[f\]/,
      /ackedPushEntry\.set\(item\.hash, serverClean\)/,
      /clearOutboxIfMatches\(entry\.hash, sentSig\)/,
      /queuePush\(state\.catalog\.get\(ob\.entry\.hash\)/,
      /cat\[f\] = clean\[f\]/])
    assert(m.test(shared), "outbox merge fix missing: " + m);
  assert(!/if \(pendingPush\.has\(item\.hash\) \|\| pushOutbox\[item\.hash\]\) continue;/.test(shared),
    "whole-row outbox merge-skip remains");
  /* Behavioural: extract the changed-fields helper and prove a
     stale snapshot (entry == base) is not a pending edit, while a
     real local edit lists only its own field. */
  const helper = shared.match(/function outboxChangedFields[\s\S]*?\n  \}/)[0];
  const out = await evaluate(`(() => {
    const SERVER_OWNED_FIELDS = new Set(["hash","_version","version","updated",
      "status","archiveKey","archive_key","promotedAt","promoted_at",
      "rejectKey","reject_key","rejectedAt","rejected_at","change_seq",
      "added_by","staging_key","preview_key","preview_url","original_url"]);
    ${helper}
    const base = {hash:"h", people:["Kid"], autoPeople:["Kid"],
      peopleSource:"auto", autoReviewed:false, fav:false};
    const stale = {entry:{...base, updated:"2027-01-02T00:00:00Z"}, baseEntry:base};
    const edited = {entry:{...base, fav:true}, baseEntry:base};
    return {stale: outboxChangedFields(stale),
      edited: outboxChangedFields(edited)};
  })()`);
  assert(out.stale.length === 0 && JSON.stringify(out.edited) === '["fav"]',
    "outbox changed-fields wrong: " + JSON.stringify(out));
  return "stale outbox cleared, field-level merge, conflict adopts into catalog";
});

await test("G46 animation polish: mock motion, flows unchanged", async () => {
  const index = readFileSync(join(BUNDLE_DIR, "index.html"), "utf8");
  const shared = readFileSync(join(HERE, "..", "shared.js"), "utf8");
  for (const m of [/--ease-out:cubic-bezier\(0\.23,1,0\.32,1\)/,
      /--ease-in-out:cubic-bezier\(0\.77,0,0\.175,1\)/,
      /--ease-drawer:cubic-bezier\(0\.32,0\.72,0,1\)/,
      /ark-tag-next 120ms/, /ark-sheet-in var\(--d-sheet\) var\(--ease-drawer\)/,
      /ark-heartbeat 1\.2s/, /transition:transform 400ms ease,opacity 400ms ease/,
      /nav-pill\{transition:transform var\(--d-screen\) var\(--ease-in-out\)/,
      /ark-promoting \.ready-tile/, /prefers-reduced-motion:reduce/])
    assert(m.test(index), "animation polish missing: " + m);
  for (const m of [/sharedMenuIn 160ms cubic-bezier\(0\.23,1,0\.32,1\)/,
      /sharedPulse 1\.2s ease-in-out/, /sharedToastIn 400ms ease/,
      /ark-promoting/, /ark-promote-complete/])
    assert(m.test(shared), "shared animation polish missing: " + m);
  assert(!/requestAnimationFrame\(frame\)/.test(index.slice(
    index.indexOf("function animateCounts"), index.indexOf("const nextFrame"))),
    "counts must swap instantly, never tween");

  const out = await evaluate(`(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const cs = el => getComputedStyle(el);
    setPeople(["Kid","Tot","Pip","Jo"]);
    const savedItems = state.items, savedCatalog = state.catalog;
    const thumb = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

    /* counts instant */
    const countHost = document.createElement("div");
    countHost.innerHTML = '<span data-count-key="g46" data-count="68">68</span>';
    document.body.appendChild(countHost);
    animateCounts(countHost);
    countHost.firstChild.dataset.count = "67";
    animateCounts(countHost);
    const count = {text:countHost.firstChild.textContent,
      changed:countHost.firstChild.classList.contains("count-changed"),
      anim:cs(countHost.firstChild).animationName};
    countHost.remove();

    /* Sort stagger once, never on return */
    window.__arkpileSortStaggerDone = false;
    document.querySelectorAll(".screen").forEach(el =>
      el.classList.toggle("hidden", el.id !== "view-sort"));
    gotoStep("piles");
    const staggerFirst = document.querySelectorAll("#panel-piles .stagger-in").length;
    const staggerEl = document.querySelector("#panel-piles .stagger-in");
    const staggerStyle = staggerEl ? {name:cs(staggerEl).animationName,
      dur:cs(staggerEl).animationDuration} : {};
    await wait(800);
    gotoStep("add"); gotoStep("piles");
    const staggerReturn = document.querySelectorAll("#panel-piles .stagger-in").length;

    /* Add heartbeat + newly-done check pop only */
    const pulse = document.createElement("span"); pulse.className = "bs-pulse";
    document.body.appendChild(pulse);
    const pulseStyle = {name:cs(pulse).animationName, dur:cs(pulse).animationDuration};
    pulse.remove();
    const surface = document.createElement("div");
    const stageHTML = states => '<ul class="bs-stages">' + states.map(s =>
      '<li class="' + s + '"><span class="bs-stage-icon">✓</span></li>').join("") + '</ul>';
    surface.innerHTML = stageHTML(["done","active","pending","pending"]);
    document.body.appendChild(surface); bindBatchSurface(surface);
    const popBefore = surface.querySelectorAll(".just-done").length;
    surface.innerHTML = stageHTML(["done","done","pending","pending"]);
    bindBatchSurface(surface);
    const popNew = surface.querySelectorAll(".just-done").length;
    surface.innerHTML = stageHTML(["done","done","pending","pending"]);
    bindBatchSurface(surface);
    const popReplay = surface.querySelectorAll(".just-done").length;
    surface.remove();

    /* Tag advance + correction sheet computed motion */
    const preview = document.querySelector("#preview");
    preview.className = "preview tag-stage slide-next";
    preview.innerHTML = '<div id="g46-tag-child">photo</div>';
    const tagChild = document.querySelector("#g46-tag-child");
    const tagStyle = {name:cs(tagChild).animationName, dur:cs(tagChild).animationDuration};
    const sheet = document.createElement("div");
    sheet.className = "face-picker-panel"; sheet.textContent = "Who?";
    document.body.appendChild(sheet);
    const sheetStyle = {name:cs(sheet).animationName, dur:cs(sheet).animationDuration,
      timing:cs(sheet).animationTimingFunction};
    sheet.remove();

    /* Bursts: keeper settles, favourite untouched */
    const mkItem = (i) => ({id:"g46b"+i, hash:("g46burst"+i).padEnd(64,"0"),
      name:"g46-"+i+".jpg", size:1000, type:"image/jpeg", isVideo:false,
      isHeic:false, date:new Date(2027,0,1,0,0,i), dateSource:"file date",
      url:thumb, people:["Kid"], autoPeople:["Kid"], peopleSource:"manual",
      noPeople:false, legacyFamily:false, fav:false, del:false,
      burstKeeper:false, burstId:"g46-burst", burstGroup:"g46-burst",
      burstReviewed:false, keeper:0, notes:"", faceChecked:true,
      autoReviewed:true, dismissedFaces:[], faceResults:null,
      suggestedPeople:[], suggestionNote:""});
    state.items = [mkItem(0), mkItem(1), mkItem(2)];
    state.catalog = new Map(state.items.map(it => [it.hash,
      sanitizeCatalogEntry({...it, date:it.date.toISOString(), status:"staging"})]));
    state.items.forEach(it => state.previews.set(it.hash, thumb));
    openBurstReview();
    document.querySelector('[data-burst-keep="g46b1"]').click();
    await wait(300);
    const keeperCard = document.querySelector(".burst-card.is-keeper");
    const rejectCard = document.querySelector(".burst-card.is-reject");
    const burst = {keeper:state.items[1].burstKeeper, fav:state.items[1].fav,
      reviewed:state.items.every(x => x.burstReviewed),
      keeperTransform:keeperCard ? cs(keeperCard).transform : "",
      rejectOpacity:rejectCard ? cs(rejectCard).opacity : "",
      rejectTransform:rejectCard ? cs(rejectCard).transform : "",
      badge:!!document.querySelector(".keeper-tag")};

    /* Viewer grows from tile, close returns focus */
    const row = sanitizeCatalogEntry({hash:"g46viewer".padEnd(64,"0"),
      name:"g46-viewer.jpg", date:"2027-01-01T00:00:00Z", people:["Kid"],
      autoPeople:["Kid"], peopleSource:"manual", autoReviewed:true,
      faceChecked:true, status:"archived"});
    state.catalog.set(row.hash, row); state.previews.set(row.hash, thumb);
    const tile = document.createElement("button");
    tile.textContent = "tile";
    tile.style.cssText = "position:fixed;left:20px;top:120px;width:80px;height:80px;z-index:9999";
    document.body.appendChild(tile); tile.focus();
    openViewer([row.hash], row.hash, tile);
    const viewerCard = document.querySelector("#viewer-card");
    const viewer = {name:cs(viewerCard).animationName,
      dur:cs(viewerCard).animationDuration,
      origin:cs(viewerCard).transformOrigin,
      open:!document.querySelector("#viewer").classList.contains("hidden")};
    closeViewer();
    viewer.closed = document.querySelector("#viewer").classList.contains("hidden");
    viewer.focusBack = document.activeElement === tile;
    tile.remove();

    /* Promote tiles gather and return on failure class removal */
    const ready = document.createElement("div");
    ready.innerHTML = '<div class="ready-grid">' + Array.from({length:6},(_,i) =>
      '<div class="ready-cell"><button class="ready-tile">ready ' + i + '</button></div>').join("") + '</div>' +
      '<button id="btn-shared-promote">Promote</button>';
    document.body.appendChild(ready);
    document.documentElement.classList.add("ark-promoting");
    const readyTile = ready.querySelector(".ready-tile");
    const promoteDur = cs(readyTile).transitionDuration;
    await wait(560);
    const promoteGathered = {opacity:cs(readyTile).opacity, transform:cs(readyTile).transform};
    document.documentElement.classList.remove("ark-promoting");
    document.documentElement.classList.add("ark-promote-complete");
    const promoteGreen = cs(ready.querySelector("#btn-shared-promote")).backgroundColor;
    document.documentElement.classList.remove("ark-promote-complete");
    await wait(560);
    const promoteReturned = cs(readyTile).opacity;
    ready.remove();

    /* Toast retargets in place, exits downward (G44 removed it) */
    if (!document.querySelector("#toast")) {
      const t = document.createElement("div");
      t.id = "toast"; t.className = "toast hidden"; t.setAttribute("role","status");
      document.body.appendChild(t);
    }
    toast("first", 10000); await wait(460);
    const toastEl = document.querySelector("#toast");
    const toastFirst = {text:toastEl.textContent, dur:cs(toastEl).transitionDuration,
      transform:cs(toastEl).transform};
    toast("second", 20);
    const toastSecondText = toastEl.textContent;
    await wait(520);
    const toastExit = {hidden:toastEl.classList.contains("hidden"),
      transform:cs(toastEl).transform, height:toastEl.offsetHeight};

    /* Bottom nav: indicator only, content instant */
    document.querySelector('[data-nav="memories"]').click();
    const pill = document.querySelector(".bottom-nav .nav-pill");
    const nav = {current:document.querySelector('[data-nav="memories"]').getAttribute("aria-current"),
      memoriesVisible:!document.querySelector("#view-memories").classList.contains("hidden"),
      pillDur:cs(pill).transitionDuration, pillTiming:cs(pill).transitionTimingFunction,
      badgeAnim:cs(document.querySelector("#nav-sort-badge")).animationName};
    document.querySelector('[data-nav="sort"]').click();

    /* Faces rows capped stagger */
    gotoStep("add"); renderFaceRefs(); renderFaceSetup();
    const refBoxes = Array.from(document.querySelectorAll("#face-refs .ref-box"));
    const faces = {rows:refBoxes.length,
      delays:refBoxes.map(el => cs(el).animationDelay),
      dur:refBoxes[0] ? cs(refBoxes[0]).animationDuration : ""};

    state.items = savedItems; state.catalog = savedCatalog;
    return {count, staggerFirst, staggerStyle, staggerReturn, pulseStyle,
      popBefore, popNew, popReplay, tagStyle, sheetStyle, burst, viewer,
      promoteDur, promoteGathered, promoteGreen, promoteReturned,
      toastFirst, toastSecondText, toastExit, nav, faces};
  })()`);
  assert(out.count.text === "67" && !out.count.changed && out.count.anim === "none",
    "count not instant: " + JSON.stringify(out.count));
  assert(out.staggerFirst > 0 && out.staggerStyle.name === "ark-rise-10" &&
    out.staggerStyle.dur === "0.24s" && out.staggerReturn === 0,
    "Sort stagger wrong/replayed: " + JSON.stringify(out));
  assert(out.pulseStyle.name === "ark-heartbeat" && out.pulseStyle.dur === "1.2s" &&
    out.popBefore === 0 && out.popNew === 1 && out.popReplay === 0,
    "upload heartbeat/check pop wrong: " + JSON.stringify(out));
  assert(out.tagStyle.name === "ark-tag-next" && out.tagStyle.dur === "0.12s",
    "Tag advance wrong: " + JSON.stringify(out.tagStyle));
  assert(out.sheetStyle.name === "ark-sheet-in" && out.sheetStyle.dur === "0.32s" &&
    /0\.32, 0\.72, 0, 1/.test(out.sheetStyle.timing),
    "correction sheet wrong: " + JSON.stringify(out.sheetStyle));
  assert(out.burst.keeper && !out.burst.fav && out.burst.reviewed && out.burst.badge &&
    /matrix\(1\.02/.test(out.burst.keeperTransform) &&
    out.burst.rejectOpacity === "0.78" && /matrix\(0\.98/.test(out.burst.rejectTransform),
    "burst keeper wrong: " + JSON.stringify(out.burst));
  assert(out.viewer.open && out.viewer.closed && out.viewer.focusBack &&
    out.viewer.name === "ark-viewer-in" && out.viewer.dur === "0.24s" &&
    !/^50% 50%$/.test(out.viewer.origin),
    "viewer origin/close wrong: " + JSON.stringify(out.viewer));
  assert(/0\.48s/.test(out.promoteDur) && out.promoteGathered.opacity === "0" &&
    /matrix\(0\.5/.test(out.promoteGathered.transform) &&
    out.promoteReturned === "1" && /rgb\(46, 107, 79\)/.test(out.promoteGreen),
    "promote gather/return/green wrong: " + JSON.stringify(out));
  assert(out.toastFirst.text === "first" && /0\.4s/.test(out.toastFirst.dur) &&
    out.toastSecondText === "second" && out.toastExit.hidden &&
    out.toastExit.height > 0,
    "toast wrong: " + JSON.stringify(out));
  assert(out.nav.current === "page" && out.nav.memoriesVisible &&
    out.nav.pillDur === "0.24s" && /0\.77, 0, 0\.175, 1/.test(out.nav.pillTiming) &&
    out.nav.badgeAnim === "none",
    "bottom nav wrong: " + JSON.stringify(out.nav));
  assert(out.faces.rows === 4 && out.faces.dur === "0.24s" &&
    JSON.stringify(out.faces.delays) === JSON.stringify(["0s","0.045s","0.09s","0.135s"]),
    "Faces stagger wrong: " + JSON.stringify(out.faces));

  /* Reduced motion: opacity/instant variants, no travel/pulse */
  await page("Emulation.setEmulatedMedia", {features:[
    {name:"prefers-reduced-motion", value:"reduce"}]});
  const reduced = await evaluate(`(() => {
    const cs = el => getComputedStyle(el);
    const pulse = document.createElement("span"); pulse.className = "bs-pulse";
    const sheet = document.createElement("div"); sheet.className = "face-picker-panel";
    document.body.append(pulse, sheet);
    const preview = document.querySelector("#preview");
    preview.className = "preview tag-stage slide-next";
    preview.innerHTML = '<div id="g46-reduced-tag">photo</div>';
    const result = {
      pulseAnim:cs(pulse).animationName,
      sheetAnim:cs(sheet).animationName,
      tagAnim:cs(document.querySelector("#g46-reduced-tag")).animationName,
      pillDur:cs(document.querySelector(".bottom-nav .nav-pill")).transitionDuration,
      toastProp:cs(document.querySelector("#toast")).transitionProperty};
    pulse.remove(); sheet.remove();
    return result;
  })()`);
  await page("Emulation.setEmulatedMedia", {features:[]});
  assert(reduced.pulseAnim === "none" && reduced.sheetAnim === "ui-fade" &&
    reduced.tagAnim === "none" && reduced.pillDur === "0s" &&
    reduced.toastProp === "opacity",
    "reduced motion wrong: " + JSON.stringify(reduced));

  /* Screenshot proof: Sort cold-start frame + settled frame */
  await evaluate(`(() => {
    /* realistic live shape: 103 / review68 / bursts21x80 / badge95 */
    setPeople(["Kid","Tot","Pip","Jo"]);
    state.items = []; state.catalog = new Map();
    const sizes = [3,3,3,3,3,3,3,2,2,2,2,2,2,6,6,7,7,4,4,5,8];
    let i = 0, burstAuto = 53;
    const add = (auto, group, status) => {
      const hash = "g46s-" + String(i).padStart(3,"0"); i++;
      state.catalog.set(hash, sanitizeCatalogEntry({hash,
        name:"g46s-"+i+".jpg", date:"2027-01-01T00:00:00Z",
        people:["Kid"], autoPeople:["Kid"],
        peopleSource:auto ? "auto" : "manual", autoReviewed:!auto,
        faceChecked:true, burstGroup:group || "",
        burstReviewed:group ? false : null, status:status || "staging"}));
    };
    sizes.forEach((n,gi) => { for (let k=0;k<n;k++) {
      const auto = burstAuto > 0; if (auto) burstAuto--;
      add(auto, "burst-g46s-"+gi); }});
    for (let k=0;k<15;k++) add(true,"");
    for (let k=0;k<7;k++) add(false,"");
    add(false,"","archived");
    window.__arkpileSortStaggerDone = false;
    document.querySelectorAll(".screen").forEach(el =>
      el.classList.toggle("hidden", el.id !== "view-sort"));
    gotoStep("piles"); renderPiles();
  })()`);
  await new Promise(r => setTimeout(r, 90));
  const shotDir = join(HERE, "screenshots");
  mkdirSync(shotDir, {recursive:true});
  let shot = await page("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(shotDir, "animation-polish-sort-frame-v14647.png"),
    Buffer.from(shot.result.data, "base64"));
  await new Promise(r => setTimeout(r, 900));
  shot = await page("Page.captureScreenshot", {format:"png"});
  writeFileSync(join(shotDir, "animation-polish-sort-settled-v14647.png"),
    Buffer.from(shot.result.data, "base64"));
  return "11 proposals computed+behavioural, counts instant, keeper!=fav, reduced ok, screenshots saved";
});

const failed = results.filter(r => !r.ok);
console.log(`\nGOLDEN ${results.length - failed.length}/${results.length} passed` +
  (consoleErrors.length ? ` (console exceptions: ${consoleErrors.length})` : ""));
proc.kill(); mirror.close();
process.exit(failed.length ? 1 : 0);
