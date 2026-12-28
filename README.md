# ArkPile

Preserving what matters through the flood of photos, one pile at a time.

ArkPile is a local-first family photo sorter. Add photos and videos, sort them into piles, tag the people in them (face recognition runs entirely on your device), build Memories, and export the keepers.

- Photos, videos and face data never leave your device. There is no account and no upload.
- Everything is stored in your browser on that device. A different browser or device starts fresh; catalog export/import can move tags and Memories between devices.
- Originals are never modified or deleted. Export copies keepers only.

Face recognition uses @vladmandic/face-api 1.7.15 with TensorFlow.js, bundled with the app. Model files live in `assets/face-model/`.
