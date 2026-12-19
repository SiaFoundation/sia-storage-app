---
applyTo: 'packages/core/**'
---

# Shared TS core

- The AppService facade in `src/app/` is the only surface platform apps call. New
  capability is exposed by adding to a namespace under `src/app/namespaces/`, not by
  widening what apps may import.
- DB operations live in `src/db/operations/`, take `(db, ...args)` as their first
  parameter, and are wrapped by the facade's `db` namespace. SQL belongs here and
  nowhere else.
- Export new surface through a specific subpath in `package.json` `exports`. Do not
  re-export across barrels, and do not leave a passthrough re-export behind after
  moving something.
- A change to upload, sync, import, trash, or delete behavior needs a test under
  `apps/integration/test/`. A unit test does not cover two devices disagreeing.
- The library keeps three records beside its file and folder rows, each for another
  reader. The feed is what a storage-provider shell, the folder in Finder or File
  Explorer, reads to follow the library. `feedSeq` on `files` and `directories` is the
  order rows were written in on this device, and `feed_departures` has a row for each
  item that left a folder (`src/db/operations/providerChanges.ts`, read through
  `app.provider.list` and `changes`). `mount_copies`, described next, is which files the
  shell's folder holds whole. `path_changes` records a folder's delete, rename or move
  made on this device and the moves and deletes a shell's batch makes, each with its
  time, for the trash's 30 days. Sync-down applies them to another device's older file
  that arrives after one (`src/db/operations/pathChanges.ts`). A shell sends what was
  changed in its folder while it was not running as one batch through
  `app.provider.applyBatch` (`src/db/operations/providerBatch.ts`). The Windows shell
  also keeps a file of its own, outside the library, with where each item was when the
  folder and the library last agreed
  (`apps/desktop/native/windows/provider/agreedState.ts`).
- A device has up to two places for a file's bytes. The cache is this app's own
  folder, recorded in `fs` with one row per version. The mount is the folder a file
  manager shows, where the operating system keeps its own copy, recorded in
  `mount_copies` with one row per file. A version waiting to upload is always in the
  cache, since the uploader reads nothing else, and an uploaded version the mount holds
  whole has no cache copy (`src/services/localCopies.ts`). Code that asks whether a file
  is on the device reads both.
