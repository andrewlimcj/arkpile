# ArkPile

Preserving what matters through the flood of photos, one pile at a time.

ArkPile is a local-first family photo sorter. Add photos and videos, sort them into piles, tag the people in them (face recognition runs entirely on your device), build Memories, and export the keepers.

- Photos, videos and face data never leave your device. There is no account and no upload.
- Everything is stored in your browser on that device. A different browser or device starts fresh; catalog export/import can move tags and Memories between devices.
- Originals are never modified or deleted. Export copies keepers only.

Face recognition uses @vladmandic/face-api 1.7.15 with TensorFlow.js, bundled with the app. Model files live in `assets/face-model/`.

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
