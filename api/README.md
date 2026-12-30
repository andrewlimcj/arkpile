# ArkPile API — shared pile (Cloudflare Worker + D1 + S3)

The shared-mode backend for ArkPile. One Worker serves the app and API
same-origin (passkeys require this); photo/video bytes travel phone ↔ S3
directly via presigned URLs and never pass through Cloudflare. Face
detection and face descriptors stay on each device — only tags, face-box
coordinates, and reference-photo crops sync.

## Architecture

- `worker.js` — API + auth + serving. Proxies the published static app
  (GitHub Pages build), widens CSP only for the S3 bucket and the model
  host, injects `shared.js`. Passkey (WebAuthn) invite-only registration,
  30-day HttpOnly session cookie, admin invite minting. Session-gated
  presigned S3 URLs (single + batch + multipart), shared catalog API with
  manual-beats-auto tag merging, descriptor fields stripped server-side.
- `shared.js` — client shared-mode layer injected into the app: auth
  overlay, shared chip + background status bar, pull/push sync, parallel
  uploads with dedupe, preview backfill, face-reference sync (crops up,
  descriptors generated locally on each device).
- `schema.sql`, `schema-phase1.sql` — D1 catalog schema (items, people,
  memories, events, users, credentials, sessions, invites, face_refs).
- `deploy.py` — bundles `shared.js` + icons into `worker.js` and deploys
  via the Cloudflare API. `cf_call.py` — generic Cloudflare API helper.

Storage: one private S3 bucket (`staging/`, `previews/`,
`face-references/`, `rejects/`, `manifest/`, `archive/`), versioning on,
public access blocked, TLS-only, rejects expire after 90 days. The Worker
IAM user has no delete permission on `archive/`.

## Setup (your own stack)

1. Create the S3 bucket (private, versioning, SSE-S3, CORS for your web
   origin: PUT/GET/HEAD, expose ETag) and a scoped IAM user for the Worker
   (Put/Get/Head on the prefixes above; no DeleteObject on `archive/`).
2. Create a D1 database and apply `schema.sql` then `schema-phase1.sql`.
3. Set Worker secrets (names only — values never in code):
   - `AWS_ACCESS_KEY_ID`
   - `AWS_SECRET_ACCESS_KEY`
   - `TEST_TOKEN` (bootstrap invite minting; rotate/disable after setup)
4. Bind D1 as `DB` on the Worker.
5. Configure constants at the top of `worker.js` (bucket, region, app
   source URL) for your deployment.
6. Deploy: set `CLOUDFLARE_ACCOUNT_ID` and `ARKPILE_D1_DATABASE_ID`
   environment variables, then run `python3 deploy.py` (adapt its
   Cloudflare auth to your own API token).
7. Mint the first invite: `POST /api/admin/invites` with the
   `x-arkpile-test` header, or from a signed-in admin session. Invite
   codes are hashed, single-use, 7-day.

## Notes

- Single-household by design: invite-only, one shared catalog, no
  multi-tenancy. Each family runs its own stack.
- Uploads are parallel (6 concurrent, adaptive), multipart above 25 MB,
  hash-deduped before transfer. Catalog rows are created as soon as an
  original lands; orphaned originals reconcile on next app open.
- No licence file yet — all rights reserved by default.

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
