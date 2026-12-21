## 0.0.24 (2026-12-21)

### Features

- `app.provider.applyBatch` applies, in one transaction, where each file and folder in a storage-provider shell's folder ended up while the shell was not running, and when, and answers each file entry on its own. `app.provider.create` takes, as `saved`, the time a file's bytes were saved and the version they were edited from, adds nothing for the same bytes sent again, and answers `stale` for bytes it keeps as a past version.
- `files.recent` and the library's `ADDED` sort give a file another device added the time that device uploaded it, rather than the time it reached this device, and `files.recent` reports it in `addedAt`. Its new `updated` field is true when another version of the file is live or in the trash. Sync down records that upload time through the new `files.recordAddedElsewhere`.

### Fixes

- A file another device put in a folder before this device deleted, renamed or moved that folder follows the change when it syncs here, instead of bringing the folder back at its old path.

## 0.0.23 (2026-12-08)

### Features

- `anchorLibrary` from `@siastorage/core/app/providerAnchor` names the library a provider anchor came from, so a shell can tell when a reset replaced the library it holds files from.
- `app.provider.restore` takes a file that `app.provider.trash` put in the trash back out, for a file provider such as the Windows folder when the user puts a deleted file back. It takes the item id and the content version the caller holds, and restores only that version, with the file's other versions trashed with it, so the rest of a deleted folder stays in the trash. It answers the item, as it is and with nothing restored when the file still has a live version, or null when no trashed version of the file has that content version. `app.files.restoreTrashedVersion` does the restoring, by stack id and content hash, and checks for a live version in the transaction that restores, so a version restored or saved at the same moment stays current.
- A file saved again and again in the Finder folder while offline or behind on uploads uploads only its newest save, instead of every save in turn. A save that a share link names, or that has started uploading, still uploads. `app.uploader.withdraw` takes a file off the upload queue unless a batch holds it and says which, `app.files.deleteIfUnsentOlderVersion` deletes an older version that never left this device, and `app.thumbnails.createForLiveFile` records a thumbnail only while its file is live.
- A file saved again within 30 seconds in the Finder folder waits to upload until the saves stop for 30 seconds, or for at most 2 minutes, so an app that saves every few seconds uploads a few versions instead of hundreds. A file's first save, a save after a longer pause and a newly added file upload at once as before, and sharing a waiting file uploads it at once. `app.uploader.enqueueSave` queues a Finder save, holding it after a recent save of the same file.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version. `app.shares.syncLinksAndTrashOlderVersions` runs the pass after listing the account's share links, and `app.files.trashOlderVersions` runs it without the listing.

### Fixes

- `ConnectionState` has `connectionProblem`, which says what kind of failure `connectionError` describes: `unreachable`, `no-account`, `key-refused` or `no-client`. Code that builds a whole `ConnectionState` sets it, to null where it has no kind.
- `MountAdapter.changes` may resolve `null` while the integration it reads from is not connected, and the mount service then leaves its record of downloaded files as it is.
- `app.provider.create` for a folder the library already has at that path answers that folder instead of throwing.
- `app.provider` takes a Windows handoff path, written with either separator and either case of drive letter. It read paths with forward slashes only, and refused every path a Windows integration named.
- Files queued with `app.uploader` before the uploader is initialized wait and are queued when it starts, instead of the call throwing.
- Adds `@siastorage/core/lib/ipcEndpoint`, which says where a daemon socket is reached, and on Windows names the daemon's pipe at random and has a client check the daemon's secret before sending anything.
- Checking whether a file is uploaded to an indexer reads only an index on objects by file and indexer, which the first launch after updating builds once.
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Tag changes, favorites and folder renames and moves stamp each changed file without reordering the versions of any file, and restamp a newer version only when an older one has no room left below it, so an older version no longer becomes the file the library shows and an edit another device made to the newer version is kept. `files.renameFile` refreshes the cached row of every version it renames.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 0.0.22 (2026-11-20)

### Features

- `cache.clear` removes the local copy of every file already uploaded to the current indexer, as Clear local files does on mobile, after any eviction pass already running. Eviction results report `bytesFreed`.
- `settings.getCacheMinAge` and `setCacheMinAge` store how long an uploaded file is kept after its last use, `cache.evict` runs one eviction pass with it, and a call during a running pass gets that pass's result.
- `fs.evictionCandidates` and `fs.trashedCachedFiles` take the indexer URL to check, `localObjects.countForFileOnIndexer` is added, and `settings.setIndexerURL` re-reports every file to the provider feed when the URL changes.
- A library can be shown in a mount, a folder a file manager keeps its own copies in (`settings.setMount`). The new `mount_copies` table records which version of each file the mount holds, kept by `provider.fetch`, `fetchRange`, `create`, `write`, `rename` and `trash`, and `provider.touch` records that a file was opened there. An item's `downloaded` is also true for a file the mount holds whole, and `cache.bytesOnDevice` counts both places.
- On a library with a mount, the eviction pass also frees the mount's copies of uploaded files unused for the hold time, asking the system to remove each through the host adapter's new `dehydrate`. `cache.startClear` and `cache.clearState` start a clear without waiting and follow it, and every provider anchor and file metadata version carries an item format, so an integration lists the library again once.
- A host passes a `mount` adapter that lists the files the system holds in the mount, and each eviction pass corrects the `mount_copies` table from that list. `provider.mountChanged` lets an integration ask for an early read of it.
- On a library with a mount, the cache copy of a file is removed once the file is on the current indexer and the mount holds it whole: when the system reports the file, after an upload is saved, after thumbnails are made and at the start of each eviction pass. The host's `mount` adapter gains `resend`, which asks the system to hand a file's bytes back, and `provider.write` keeps bytes that match the current version as its cache copy when it has none and is not on the current indexer, so a file only the mount holds can upload again after the indexer is changed.
- `app.provider.thumbnail` returns a file's 512px thumbnail for a File Provider host, and a cloud-only file's `modifiedAt` reads one second later once its 512px thumbnail is on the device, which is what makes Finder ask again for a thumbnail it failed to get.
- `provider.fetchRange` takes the content version the system asked for and a `strict` flag, and returns the item for the version it served. With `strict` it rejects when that version is no longer the current one.
- `files.recent(indexerURL, limit)` returns the files most recently added to the device, newest first, with their folder and whether each is uploaded to that indexer, local or lost, and `useRecentFiles(limit)` reads it from the library cache.
- `shares.filesToShare` returns the files a link is about to be made for, with their sizes and folders, and it and `shares.links` list files with the top of the library first, then by folder path, then by name, using the library's natural name sort.
- `thumbnails.read(fileId, size)` returns one version's thumbnail as base64 image data, downloading it if only another device has it, or null when no thumbnail of that size has synced or the file is trashed or deleted.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A trashed file leaves its folder and remembers the folder's path, which restore recreates, and a folder emptied by trashing or deleting its last file is removed, as sync-down already does on other devices. `files.trashFile` takes `keepFolder` and `directories.deleteAndTrashFiles` takes `keepParent` to leave that folder in place. `TrashEntry` gains `kind` and `files`, with a deleted folder listed as one `folder` entry, its `folder` is now the path the entry restores into, and `FileMetadata` gains `trashedFolder`. `restoredText` takes the entry's kind, `directories.deleteAndTrashFiles` runs in one transaction, and `renameFile`, `moveFile`, `trashFile` and `tombstoneFile` given a trashed file's id do nothing.

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- Provider items report a file whose object is on the current indexer as not uploading, even while its upload entry is still open.
- Trashing a file takes it off every share link for good, share link files no longer have a `trashed` state, and `directories.delete` throws for a folder that still holds files.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- `fs.calcNotBackedUpSize(indexerURL)` returns the bytes of local file copies that cache eviction keeps because none has a backup it accepts.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- Cache eviction holds a backed-up file for an hour after its last use by default instead of a day, and a read records a file as used at most every 5 minutes instead of every hour. `createAppService` takes `cacheMinAgeMs` and `usedAtUpdateIntervalMs` to set both.

## 0.0.22-rc.3 (2026-11-20)

### Features

- `cache.clear` removes the local copy of every file already uploaded to the current indexer, as Clear local files does on mobile, after any eviction pass already running. Eviction results report `bytesFreed`.
- `settings.getCacheMinAge` and `setCacheMinAge` store how long an uploaded file is kept after its last use, `cache.evict` runs one eviction pass with it, and a call during a running pass gets that pass's result.
- `fs.evictionCandidates` and `fs.trashedCachedFiles` take the indexer URL to check, `localObjects.countForFileOnIndexer` is added, and `settings.setIndexerURL` re-reports every file to the provider feed when the URL changes.
- A library can be shown in a mount, a folder a file manager keeps its own copies in (`settings.setMount`). The new `mount_copies` table records which version of each file the mount holds, kept by `provider.fetch`, `fetchRange`, `create`, `write`, `rename` and `trash`, and `provider.touch` records that a file was opened there. An item's `downloaded` is also true for a file the mount holds whole, and `cache.bytesOnDevice` counts both places.
- On a library with a mount, the eviction pass also frees the mount's copies of uploaded files unused for the hold time, asking the system to remove each through the host adapter's new `dehydrate`. `cache.startClear` and `cache.clearState` start a clear without waiting and follow it, and every provider anchor and file metadata version carries an item format, so an integration lists the library again once.
- A host passes a `mount` adapter that lists the files the system holds in the mount, and each eviction pass corrects the `mount_copies` table from that list. `provider.mountChanged` lets an integration ask for an early read of it.
- On a library with a mount, the cache copy of a file is removed once the file is on the current indexer and the mount holds it whole: when the system reports the file, after an upload is saved, after thumbnails are made and at the start of each eviction pass. The host's `mount` adapter gains `resend`, which asks the system to hand a file's bytes back, and `provider.write` keeps bytes that match the current version as its cache copy when it has none and is not on the current indexer, so a file only the mount holds can upload again after the indexer is changed.
- `app.provider.thumbnail` returns a file's 512px thumbnail for a File Provider host, and a cloud-only file's `modifiedAt` reads one second later once its 512px thumbnail is on the device, which is what makes Finder ask again for a thumbnail it failed to get.
- `provider.fetchRange` takes the content version the system asked for and a `strict` flag, and returns the item for the version it served. With `strict` it rejects when that version is no longer the current one.
- `files.recent(indexerURL, limit)` returns the files most recently added to the device, newest first, with their folder and whether each is uploaded to that indexer, local or lost, and `useRecentFiles(limit)` reads it from the library cache.
- `shares.filesToShare` returns the files a link is about to be made for, with their sizes and folders, and it and `shares.links` list files with the top of the library first, then by folder path, then by name, using the library's natural name sort.
- `thumbnails.read(fileId, size)` returns one version's thumbnail as base64 image data, downloading it if only another device has it, or null when no thumbnail of that size has synced or the file is trashed or deleted.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A trashed file leaves its folder and remembers the folder's path, which restore recreates, and a folder emptied by trashing or deleting its last file is removed, as sync-down already does on other devices. `files.trashFile` takes `keepFolder` and `directories.deleteAndTrashFiles` takes `keepParent` to leave that folder in place. `TrashEntry` gains `kind` and `files`, with a deleted folder listed as one `folder` entry, its `folder` is now the path the entry restores into, and `FileMetadata` gains `trashedFolder`. `restoredText` takes the entry's kind, `directories.deleteAndTrashFiles` runs in one transaction, and `renameFile`, `moveFile`, `trashFile` and `tombstoneFile` given a trashed file's id do nothing.

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- Provider items report a file whose object is on the current indexer as not uploading, even while its upload entry is still open.
- Trashing a file takes it off every share link for good, share link files no longer have a `trashed` state, and `directories.delete` throws for a folder that still holds files.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- `fs.calcNotBackedUpSize(indexerURL)` returns the bytes of local file copies that cache eviction keeps because none has a backup it accepts.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- Cache eviction holds a backed-up file for an hour after its last use by default instead of a day, and a read records a file as used at most every 5 minutes instead of every hour. `createAppService` takes `cacheMinAgeMs` and `usedAtUpdateIntervalMs` to set both.

## 0.0.22-rc.2 (2026-11-18)

### Features

- `cache.clear` removes the local copy of every file already uploaded to the current indexer, as Clear local files does on mobile, after any eviction pass already running. Eviction results report `bytesFreed`.
- `settings.getCacheMinAge` and `setCacheMinAge` store how long an uploaded file is kept after its last use, `cache.evict` runs one eviction pass with it, and a call during a running pass gets that pass's result.
- `fs.evictionCandidates` and `fs.trashedCachedFiles` take the indexer URL to check, `localObjects.countForFileOnIndexer` is added, and `settings.setIndexerURL` re-reports every file to the provider feed when the URL changes.
- A library can be shown in a mount, a folder a file manager keeps its own copies in (`settings.setMount`). The new `mount_copies` table records which version of each file the mount holds, kept by `provider.fetch`, `fetchRange`, `create`, `write`, `rename` and `trash`, and `provider.touch` records that a file was opened there. An item's `downloaded` is also true for a file the mount holds whole, and `cache.bytesOnDevice` counts both places.
- On a library with a mount, the eviction pass also frees the mount's copies of uploaded files unused for the hold time, asking the system to remove each through the host adapter's new `dehydrate`. `cache.startClear` and `cache.clearState` start a clear without waiting and follow it, and every provider anchor and file metadata version carries an item format, so an integration lists the library again once.
- A host passes a `mount` adapter that lists the files the system holds in the mount, and each eviction pass corrects the `mount_copies` table from that list. `provider.mountChanged` lets an integration ask for an early read of it.
- On a library with a mount, the cache copy of a file is removed once the file is on the current indexer and the mount holds it whole: when the system reports the file, after an upload is saved, after thumbnails are made and at the start of each eviction pass. The host's `mount` adapter gains `resend`, which asks the system to hand a file's bytes back, and `provider.write` keeps bytes that match the current version as its cache copy when it has none and is not on the current indexer, so a file only the mount holds can upload again after the indexer is changed.
- `app.provider.thumbnail` returns a file's 512px thumbnail for a File Provider host, and a cloud-only file's `modifiedAt` reads one second later once its 512px thumbnail is on the device, which is what makes Finder ask again for a thumbnail it failed to get.
- `provider.fetchRange` takes the content version the system asked for and a `strict` flag, and returns the item for the version it served. With `strict` it rejects when that version is no longer the current one.
- `files.recent(indexerURL, limit)` returns the files most recently added to the device, newest first, with their folder and whether each is uploaded to that indexer, local or lost, and `useRecentFiles(limit)` reads it from the library cache.
- `shares.filesToShare` returns the files a link is about to be made for, with their sizes and folders, and it and `shares.links` list files with the top of the library first, then by folder path, then by name, using the library's natural name sort.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A trashed file leaves its folder and remembers the folder's path, which restore recreates, and a folder emptied by trashing or deleting its last file is removed, as sync-down already does on other devices. `files.trashFile` takes `keepFolder` and `directories.deleteAndTrashFiles` takes `keepParent` to leave that folder in place. `TrashEntry` gains `kind` and `files`, with a deleted folder listed as one `folder` entry, its `folder` is now the path the entry restores into, and `FileMetadata` gains `trashedFolder`. `restoredText` takes the entry's kind, `directories.deleteAndTrashFiles` runs in one transaction, and `renameFile`, `moveFile`, `trashFile` and `tombstoneFile` given a trashed file's id do nothing.

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- Provider items report a file whose object is on the current indexer as not uploading, even while its upload entry is still open.
- Trashing a file takes it off every share link for good, share link files no longer have a `trashed` state, and `directories.delete` throws for a folder that still holds files.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- `fs.calcNotBackedUpSize(indexerURL)` returns the bytes of local file copies that cache eviction keeps because none has a backup it accepts.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- Cache eviction holds a backed-up file for an hour after its last use by default instead of a day, and a read records a file as used at most every 5 minutes instead of every hour. `createAppService` takes `cacheMinAgeMs` and `usedAtUpdateIntervalMs` to set both.

## 0.0.22-rc.1 (2026-11-05)

### Features

- `cache.clear` removes the local copy of every file already uploaded to the current indexer, as Clear local files does on mobile, after any eviction pass already running. Eviction results report `bytesFreed`.
- `settings.getCacheMaxBytes`, `setCacheMaxBytes`, `getCacheMinAge` and `setCacheMinAge` store the cache limit and minimum age, `cache.evict` runs one eviction pass with them, and a call during a running pass gets that pass's result.
- `fs.evictionCandidates` and `fs.trashedCachedFiles` take the indexer URL to check, `localObjects.countForFileOnIndexer` is added, and `settings.setIndexerURL` re-reports every file to the provider feed when the URL changes.
- `app.provider.thumbnail` returns a file's 512px thumbnail for a File Provider host, and a cloud-only file's `modifiedAt` reads one second later once its 512px thumbnail is on the device, which is what makes Finder ask again for a thumbnail it failed to get.
- `files.recent(indexerURL, limit)` returns the files most recently added to the device, newest first, with their folder and whether each is uploaded to that indexer, local or lost, and `useRecentFiles(limit)` reads it from the library cache.
- `shares.filesToShare` returns the files a link is about to be made for, with their sizes and folders, and it and `shares.links` list files with the top of the library first, then by folder path, then by name, using the library's natural name sort.
- A trashed file leaves its folder and remembers the folder's path, which restore recreates, and a folder emptied by trashing or deleting its last file is removed, as sync-down already does on other devices. `files.trashFile` takes `keepFolder` and `directories.deleteAndTrashFiles` takes `keepParent` to leave that folder in place. `TrashEntry` gains `kind` and `files`, with a deleted folder listed as one `folder` entry, its `folder` is now the path the entry restores into, and `FileMetadata` gains `trashedFolder`. `restoredText` takes the entry's kind, `directories.deleteAndTrashFiles` runs in one transaction, and `renameFile`, `moveFile`, `trashFile` and `tombstoneFile` given a trashed file's id do nothing.

### Fixes

- Trashing a file takes it off every share link for good, share link files no longer have a `trashed` state, and `directories.delete` throws for a folder that still holds files.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.

## 0.0.22-rc.0 (2026-11-04)

### Features

- `cache.clear` removes the local copy of every file already uploaded to the current indexer, as Clear local files does on mobile, after any eviction pass already running. Eviction results report `bytesFreed`.
- `settings.getCacheMaxBytes`, `setCacheMaxBytes`, `getCacheMinAge` and `setCacheMinAge` store the cache limit and minimum age, `cache.evict` runs one eviction pass with them, and a call during a running pass gets that pass's result.
- `fs.evictionCandidates` and `fs.trashedCachedFiles` take the indexer URL to check, `localObjects.countForFileOnIndexer` is added, and `settings.setIndexerURL` re-reports every file to the provider feed when the URL changes.
- `app.provider.thumbnail` returns a file's 512px thumbnail for a File Provider host, and a cloud-only file's `modifiedAt` reads one second later once its 512px thumbnail is on the device, which is what makes Finder ask again for a thumbnail it failed to get.
- `files.recent(indexerURL, limit)` returns the files most recently added to the device, newest first, with their folder and whether each is uploaded to that indexer, local or lost, and `useRecentFiles(limit)` reads it from the library cache.
- `shares.filesToShare` returns the files a link is about to be made for, with their sizes and folders, and it and `shares.links` list files with the top of the library first, then by folder path, then by name, using the library's natural name sort.
- A trashed file leaves its folder and remembers the folder's path, which restore recreates, and a folder emptied by trashing or deleting its last file is removed, as sync-down already does on other devices. `files.trashFile` takes `keepFolder` and `directories.deleteAndTrashFiles` takes `keepParent` to leave that folder in place. `TrashEntry` gains `kind` and `files`, with a deleted folder listed as one `folder` entry, its `folder` is now the path the entry restores into, and `FileMetadata` gains `trashedFolder`. `restoredText` takes the entry's kind, `directories.deleteAndTrashFiles` runs in one transaction, and `renameFile`, `moveFile`, `trashFile` and `tombstoneFile` given a trashed file's id do nothing.

### Fixes

- Trashing a file takes it off every share link for good, share link files no longer have a `trashed` state, and `directories.delete` throws for a folder that still holds files.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.

## 0.0.21 (2026-10-30)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Removes `app.db.waitUntilActive` and `DatabaseAdapter.waitUntilActive`. An adapter with a suspension gate holds a new call until the gate reopens and rejects a statement inside a transaction that was already open once a grace period has passed, and the optional `DatabaseAdapter.failFast()` returns a view of it that rejects instead of holding. The suspension manager takes a `suspendBlocker` hook and an optional `db.isInTransaction` check, and `Mutex.tryAcquire()` takes a free lock in the calling tick.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.

### Fixes

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `files.trashEntries`, `trashCount`, `restoreTrashEntries`, `deleteTrashEntries` and `emptyTrash` list the trash one file at a time, with the versions trashed with it, and act on it. Trashing and restoring keep a file's versions in order, and a file restored to a name a live file has taken since comes back as `name (restored).ext`.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.6 (2026-10-29)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Removes `app.db.waitUntilActive` and `DatabaseAdapter.waitUntilActive`. An adapter with a suspension gate holds a new call until the gate reopens and rejects a statement inside a transaction that was already open once a grace period has passed, and the optional `DatabaseAdapter.failFast()` returns a view of it that rejects instead of holding. The suspension manager takes a `suspendBlocker` hook and an optional `db.isInTransaction` check, and `Mutex.tryAcquire()` takes a free lock in the calling tick.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.

### Fixes

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `files.trashEntries`, `trashCount`, `restoreTrashEntries`, `deleteTrashEntries` and `emptyTrash` list the trash one file at a time, with the versions trashed with it, and act on it. Trashing and restoring keep a file's versions in order, and a file restored to a name a live file has taken since comes back as `name (restored).ext`.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.5 (2026-10-28)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Removes `app.db.waitUntilActive` and `DatabaseAdapter.waitUntilActive`. An adapter with a suspension gate holds a new call until the gate reopens and rejects a statement inside a transaction that was already open once a grace period has passed, and the optional `DatabaseAdapter.failFast()` returns a view of it that rejects instead of holding. The suspension manager takes a `suspendBlocker` hook and an optional `db.isInTransaction` check, and `Mutex.tryAcquire()` takes a free lock in the calling tick.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.

### Fixes

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `files.trashEntries`, `trashCount`, `restoreTrashEntries`, `deleteTrashEntries` and `emptyTrash` list the trash one file at a time, with the versions trashed with it, and act on it. Trashing and restoring keep a file's versions in order, and a file restored to a name a live file has taken since comes back as `name (restored).ext`.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.4 (2026-10-26)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Removes `app.db.waitUntilActive` and `DatabaseAdapter.waitUntilActive`. An adapter with a suspension gate holds a new call until the gate reopens and rejects a statement inside a transaction that was already open once a grace period has passed, and the optional `DatabaseAdapter.failFast()` returns a view of it that rejects instead of holding. The suspension manager takes a `suspendBlocker` hook and an optional `db.isInTransaction` check, and `Mutex.tryAcquire()` takes a free lock in the calling tick.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.

### Fixes

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `files.trashEntries`, `trashCount`, `restoreTrashEntries`, `deleteTrashEntries` and `emptyTrash` list the trash one file at a time, with the versions trashed with it, and act on it. Trashing and restoring keep a file's versions in order, and a file restored to a name a live file has taken since comes back as `name (restored).ext`.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.3 (2026-10-13)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.

### Fixes

- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.2 (2026-10-13)

### Features

- Adds `auth.builder.reconnecting` and `auth.builder.matchesExistingAppKey`, which say after approval whether the approving account already uses the app and whether a recovery phrase is one of its own. Both return null where the platform's SDK cannot say.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `@siastorage/core/lib/shareLinkText`: the expiry and mode choices an app offers for a new share link, and the title, expiry, progress and error text it shows for one.
- Removes `app.shares.create`, which made a signed URL to one object. `app.shares.createLink` makes a link to any number of files instead.
- Adds `directories.count`, the number of directories in the library.
- `downloads.downloadFile` takes a priority, `'user'` or `'background'`, and a `'user'` call for a file queued as `'background'` raises it so the queue can no longer drop it. `downloads.wasDropped(id)` reports whether the background queue dropped a file's last download. The exported `MAX_AUTO_DOWNLOAD_QUEUE` is renamed `MAX_BACKGROUND_DOWNLOADS_QUEUED`.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- `app.provider.fileIds` returns the current version's file id for each Finder item id, leaving out folders and items with no visible file.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.
- Adds `repairRawPhotoTypes` in `@siastorage/core/services/repairRawPhotoTypes` and `files.getRawPhotosStoredAsTiff()`, and `syncDownEventsBatch` runs the repair once per app instance after its first pass that reaches the end of the event stream. The repair keeps each file's `updatedAt`.
- Adds share links built on sharing keys: `app.shares.createLink`, `links`, `addLinkFiles`, `removeLinkFiles` and `revokeLink`, with `syncLinks` and the `runShareLinkSync` service keeping a `latest` link on its files' current versions while a `snapshot` link keeps the versions it was made with. `SdkAdapter` gains the sharing-key methods. Its `sharedObject` is renamed `objectFromShareUrl`, and `shareObject` attaches an object to a sharing key where it used to make a signed URL to one.

### Fixes

- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- `app.directories.getPathsForFiles` returns the folder path of many files in one call, and `useShareLinks` takes a `revalidateOnFocus` option.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- `useFileCountAll` and `useFileStatsAll` count files only and leave their thumbnails out.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- A file saved into the Finder folder gets the same type it would get from any other app, read from its contents first and its name second, so a PNG named `photo.txt` is an image on every device.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- `resolveVariant` treats the desktop `test` build as `dev`, so a test build answers dev forced-reset nonces.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- Correcting a file's type from its bytes keeps the file's `updatedAt`, so the correction cannot make an older version of a file the current one.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- `useUploadSpeed` takes an optional `refreshInterval`, and the unused `useUploadCounts` hook is removed from `@siastorage/core/stores`.
- `UploadManager` stops or parks right away when `shutdown()` or `suspend()` is called during a database poll, instead of sleeping a full poll interval first and, when suspended with a batch open, flushing that batch.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.1 (2026-09-29)

### Features

- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Adds `@siastorage/core/lib/forcedReset`, the forced-reset nonces and decision that every app shares.
- Adds `directories.count`, the number of directories in the library.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- `app.provider.fetchRange` places one byte range of a file at a path, for a shell that serves a read of part of a file rather than the whole thing.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `app.provider.write` adds the new bytes as the file's newest version, and a provider item keeps the same id across all of a file's versions. Adds `files.addVersion`, and `files.update` and `files.updateMany` no longer accept `hash`, so a file's bytes change only through a new version.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.

### Fixes

- Trashing, restoring, deleting, renaming and moving files, and creating, renaming and moving folders, each commit as one transaction, so a failure partway through leaves nothing half-applied.
- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- `withTransactionAsync` passes its body a handle bound to the transaction, and `internal.withTransaction` passes a database facade bound to it. A body must reach the database only through that handle, and using the outer adapter inside one throws `TransactionMisuseError` on node.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.

## 0.0.21-rc.0 (2026-09-21)

### Features

- Adds `directories.count`, the number of directories in the library.
- The library keeps a local apply-order record of every file and folder change, including which folder each moved or deleted item left. `directories.ensureAtPaths` and upsertMany's `directoryIdByFileId` option let bulk writers create files directly in their folders.
- The provider surface lists the whole library on one cursor, folders before files, and answers "what changed since this anchor" for one folder or everything. A moved item arrives as an update carrying its new parent, deletions and folder renames as ordinary deltas, and an anchor stays answerable for as long as a client keeps polling.
- `createRemoteAppService` takes per-channel timeouts, and its `invoke` callback now receives `(channel, args, timeoutMs)` in place of variadic arguments.

### Fixes

- Importing the package no longer throws where `process` is undefined, such as a browser renderer.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.

## 0.0.20 (2026-08-27)

### Features

- Add `internal.events`, a per-scope coalesced change signal an out-of-process listener subscribes to instead of polling.
- Add `auth.clearAppKey(indexerUrl)`, which drops one indexer's stored app key and leaves the rest in place.
- Coalesced cache invalidations run on both edges: the first change in a quiet stretch lands at once, and a stream after it lands once per window.
- Add `app.provider.changes`: what changed in a folder since an anchor, so a file browser stays fresh without re-listing.
- Add the read half of `app.provider`: describe one file or folder, and list a folder a page at a time, as an OS file browser asks for them.
- Add the wire types an OS storage-provider shell exchanges with the library, plus `directoryProviderId` for addressing a directory by row id rather than by path.
- Add the write half of `app.provider`: create, write, rename and trash, with bytes crossing by path through a directory the host nominates.
- File update operations take `updatedAt: 'now' | 'preserve' | number` in place of the `includeUpdatedAt` flag, and the update payload no longer carries `updatedAt`.

### Fixes

- queryFileCount and queryFileStats apply only the WHERE filters; a caller limit of 0 previously made them return zero counts.
- Clear local files now clears every backed-up file, instead of only those past the size and age thresholds.
- deleteLostFilesAndThumbnails only deletes files with no object on any indexer, so a file still hosted on another indexer survives one indexer's lost-file cleanup.
- Optimize the directory listing queries: file and subdirectory counts now come from one pass instead of a correlated subquery per row. Child matching is now case-sensitive.
- File download status updates more promptly when local copies are removed.
- Sync-down and upsertManyFiles now recalculate the version group a rename vacates, so a renamed stack can no longer leave its old group without a current version.
- updateFile now recalculates version currency when the auto-bumped updatedAt makes a row its group's newest, not only when the caller supplies updatedAt.

## 0.0.20-rc.0 (2026-08-25)

### Features

- Add `internal.events`, a per-scope coalesced change signal an out-of-process listener subscribes to instead of polling.
- Add `auth.clearAppKey(indexerUrl)`, which drops one indexer's stored app key and leaves the rest in place.
- Coalesced cache invalidations run on both edges: the first change in a quiet stretch lands at once, and a stream after it lands once per window.
- Add `app.provider.changes`: what changed in a folder since an anchor, so a file browser stays fresh without re-listing.
- Add the read half of `app.provider`: describe one file or folder, and list a folder a page at a time, as an OS file browser asks for them.
- Add the wire types an OS storage-provider shell exchanges with the library, plus `directoryProviderId` for addressing a directory by row id rather than by path.
- Add the write half of `app.provider`: create, write, rename and trash, with bytes crossing by path through a directory the host nominates.
- File update operations take `updatedAt: 'now' | 'preserve' | number` in place of the `includeUpdatedAt` flag, and the update payload no longer carries `updatedAt`.

### Fixes

- queryFileCount and queryFileStats apply only the WHERE filters; a caller limit of 0 previously made them return zero counts.
- Clear local files now clears every backed-up file, instead of only those past the size and age thresholds.
- deleteLostFilesAndThumbnails only deletes files with no object on any indexer, so a file still hosted on another indexer survives one indexer's lost-file cleanup.
- Optimize the directory listing queries: file and subdirectory counts now come from one pass instead of a correlated subquery per row. Child matching is now case-sensitive.
- File download status updates more promptly when local copies are removed.
- Sync-down and upsertManyFiles now recalculate the version group a rename vacates, so a renamed stack can no longer leave its old group without a current version.
- updateFile now recalculates version currency when the auto-bumped updatedAt makes a row its group's newest, not only when the caller supplies updatedAt.

## 0.0.19 (2026-08-14)

### Features

- Removed `settings.getCompletedResetVersion` and `settings.setCompletedResetVersion`. The forced-reset marker is per build variant and now lives in `app.storage` alongside the platform's other cursors.
- The import scanner schedules copies through a byte-weighted concurrency pool, paced by pending unuploaded bytes; the backlog counts only files whose bytes are still on the device, so an unuploadable lost file can never stall pacing.
- Add `fs` facade methods `removeFileByPath`, `getDeviceSpace`, and `importCopy` (the import scanner's claim-scoped copy, reading each source once with hash and progress reported from the copy, and a `move` option that consumes staged sources by rename), and exempt files referenced by in-flight `import_files` rows from the orphan sweep.
- Add DB operations and the `app.imports` facade for the `imports`/`import_files` tables, with failure-reason codes from a central registry.
- The import scanner claims, copies, and finalizes `import_files` rows into the files table, recording a reason code for every failure.
- Add the `imports` and `import_files` tables that track in-flight imports in place of `hash=''` placeholder file rows; the migration rehomes existing placeholder rows under a legacy import and adds `files.mediaAssetId`.
- Rename `FileRecord.localId` to `mediaAssetId`.
- Uploads pass a file path to the SDK instead of reading the file and pushing chunks across the FFI boundary. `UploaderAdapters.createFileReader` becomes `toFilePath`, and `PackedUploadRef.add` becomes `addPath`.
- `UploadStats` no longer includes `importingCount`; the in-flight file count comes from `app.imports.countInFlight()`.
- `app.uploader.uploadSpeed()` returns a running-average upload throughput (raw and file rates), measured over in-flight shard time only and persisted across sessions.

### Fixes

- Import copies now stop below a critical free-space floor, so a runaway import cannot drive the device to zero.
- `IMPORT_PACED_STORAGE_HEADROOM_BYTES` and `IMPORT_PACED_BACKLOG_BYTES` honor `EXPO_PUBLIC_IMPORT_HEADROOM_BYTES` and `EXPO_PUBLIC_IMPORT_BACKLOG_BYTES` overrides at bundle time.
- The import scanner accepts copy results that already carry the content hash and skips its separate hash pass.
- The uploader invalidates the library cache once per saved batch instead of twice.
- Zero-byte files no longer stall uploads: imports refuse them with an "empty file" reason, and already-imported ones are marked lost instead of retrying forever.
- Updated the Sia SDK. Slabs now carry a version field that is persisted with them; slabs stored before this release read back as version 0.

## 0.0.19-rc.1 (2026-08-11)

### Features

- Removed `settings.getCompletedResetVersion` and `settings.setCompletedResetVersion`. The forced-reset marker is per build variant and now lives in `app.storage` alongside the platform's other cursors.
- The import scanner schedules copies through a byte-weighted concurrency pool, paced by pending unuploaded bytes; the backlog counts only files whose bytes are still on the device, so an unuploadable lost file can never stall pacing.
- Add `fs` facade methods `removeFileByPath`, `getDeviceSpace`, and `importCopy` (the import scanner's claim-scoped copy, reading each source once with hash and progress reported from the copy, and a `move` option that consumes staged sources by rename), and exempt files referenced by in-flight `import_files` rows from the orphan sweep.
- Add DB operations and the `app.imports` facade for the `imports`/`import_files` tables, with failure-reason codes from a central registry.
- The import scanner claims, copies, and finalizes `import_files` rows into the files table, recording a reason code for every failure.
- Add the `imports` and `import_files` tables that track in-flight imports in place of `hash=''` placeholder file rows; the migration rehomes existing placeholder rows under a legacy import and adds `files.mediaAssetId`.
- Rename `FileRecord.localId` to `mediaAssetId`.
- Uploads pass a file path to the SDK instead of reading the file and pushing chunks across the FFI boundary. `UploaderAdapters.createFileReader` becomes `toFilePath`, and `PackedUploadRef.add` becomes `addPath`.
- `UploadStats` no longer includes `importingCount`; the in-flight file count comes from `app.imports.countInFlight()`.
- `app.uploader.uploadSpeed()` returns a running-average upload throughput (raw and file rates), measured over in-flight shard time only and persisted across sessions.

### Fixes

- Import copies now stop below a critical free-space floor, so a runaway import cannot drive the device to zero.
- `IMPORT_PACED_STORAGE_HEADROOM_BYTES` and `IMPORT_PACED_BACKLOG_BYTES` honor `EXPO_PUBLIC_IMPORT_HEADROOM_BYTES` and `EXPO_PUBLIC_IMPORT_BACKLOG_BYTES` overrides at bundle time.
- The import scanner accepts copy results that already carry the content hash and skips its separate hash pass.
- The uploader invalidates the library cache once per saved batch instead of twice.
- Zero-byte files no longer stall uploads: imports refuse them with an "empty file" reason, and already-imported ones are marked lost instead of retrying forever.
- Updated the Sia SDK. Slabs now carry a version field that is persisted with them; slabs stored before this release read back as version 0.

## 0.0.19-rc.0 (2026-07-29)

### Features

- The import scanner schedules copies through a byte-weighted concurrency pool, paced by pending unuploaded bytes; the backlog counts only files whose bytes are still on the device, so an unuploadable lost file can never stall pacing.
- Add `fs` facade methods `removeFileByPath`, `getDeviceSpace`, and `importCopy` (the import scanner's claim-scoped copy, reading each source once with hash and progress reported from the copy, and a `move` option that consumes staged sources by rename), and exempt files referenced by in-flight `import_files` rows from the orphan sweep.
- Add DB operations and the `app.imports` facade for the `imports`/`import_files` tables, with failure-reason codes from a central registry.
- The import scanner claims, copies, and finalizes `import_files` rows into the files table, recording a reason code for every failure.
- Add the `imports` and `import_files` tables that track in-flight imports in place of `hash=''` placeholder file rows; the migration rehomes existing placeholder rows under a legacy import and adds `files.mediaAssetId`.
- Rename `FileRecord.localId` to `mediaAssetId`.
- `UploadStats` no longer includes `importingCount`; the in-flight file count comes from `app.imports.countInFlight()`.

### Fixes

- Import copies now stop below a critical free-space floor, so a runaway import cannot drive the device to zero.
- `IMPORT_PACED_STORAGE_HEADROOM_BYTES` and `IMPORT_PACED_BACKLOG_BYTES` honor `EXPO_PUBLIC_IMPORT_HEADROOM_BYTES` and `EXPO_PUBLIC_IMPORT_BACKLOG_BYTES` overrides at bundle time.
- The import scanner accepts copy results that already carry the content hash and skips its separate hash pass.

## 0.0.18 (2026-06-26)

### Features

- Replace the sync-up watermark cursor with a per-object needsSyncUp dirty flag. Sync-up now pushes only changed objects, fixing both the redundant re-pushes after a large sync-down and the race where an edit could slip past the advancing cursor and never sync.

### Fixes

- Periodically reclaim account storage left behind by deleted files. A background task calls the indexer's prune endpoint about once a day (and on app start/foreground, throttled).
- Moving or permanently deleting a file now affects its entire version history, not just the current version, so older versions no longer get left behind in the original folder.
- Remove the `maxInflight` transfer-concurrency option from the SDK adapter and the `DOWNLOAD_MAX_INFLIGHT`/`UPLOAD_MAX_INFLIGHT` config constants. Transfer concurrency is now managed by the SDK.
- Exclude thumbnails from the file count in the status line. "Encrypting N files" / "Uploading N files" / "Importing N files" now count only real files, not the thumbnails generated alongside them. Thumbnails still upload — when only thumbnails remain, the status line keeps showing the state without a number.

## 0.0.17 (2026-06-10)

### Fixes

- Generate photo and video thumbnails natively, so rotated photos preview upright across formats and platforms.

## 0.0.16 (2026-06-05)

### Fixes

- File sizes now reflect the real file length. The size read at import is often wrong on Android; it's corrected to the real on-disk size after copy, then again from the size the SDK reports when the upload finishes, and any already-wrong sizes heal as files sync down.
- The launch sync screen now stays hidden when it detects a catch-up is mostly file migrations rather than new files, so returning users don't wait through it.
- Upload only current versions. Superseded versions and their thumbnails are no longer uploaded, matching the upload stats counts which already track current versions only.

## 0.0.15 (2026-05-21)

### Features

- Add empty directory cleanup operation with cascading parent deletion and sync-down integration. `queryDirectoryChildren` and `queryAllDirectoriesWithCounts` now report `fileCount` recursively (this directory plus all descendants), so a parent that holds files only in subdirectories shows the total instead of zero.
- Logging dispatches each entry to a registry of appenders. Available sinks: a console appender (logger pkg), a Node file appender (node-adapters), and a SQLite appender (`DbLogAppender` in core). Remote log shipping is a separate service that reads from the `logs` table — its toggle does not affect local persistence. Appenders support `pause` / `resume` for iOS suspension and a synchronous pre-suspend RAM flush.

### Fixes

- Batch thumbnail-size lookups in the scanner from one query per candidate to one per page.
- Add MIME and extension support for many more video (AVI, MKV, WebM, 3GP, MPEG, WMV, FLV, OGV), image (BMP, AVIF, JXL, HEIC sequence, AVCI, PSD, Canon/Nikon/Sony/Fuji/Olympus/Panasonic/Pentax RAW), audio (FLAC, OGG, Opus, AIFF, CAF, AMR, WMA, MIDI), Office/iWork/OpenDocument, ebook, archive, and installer formats, plus YAML, TOML, and common source-code extensions that resolve to `text/plain`.
- Fixed an upload race that could leave some files unsynced. Helps with https://github.com/SiaFoundation/sia-storage-app/issues/688.
- Fixed an issue where file status indicators showed a "Database is suspended" error after the app was backgrounded during an upload or download.
- Fixed picker imports occasionally getting permanently marked as "File unavailable" right after a successful import. The import scanner could race the background copy and mark just-inserted placeholders lost before their bytes had landed.
- Import scanner re-checks the fs row before marking a placeholder lost, and clears any stale "lost" reason when a file is successfully hashed.
- Fix the import scanner re-selecting `lostReason`-marked placeholders on every tick, which caused a cascade of library-cache invalidations. `FileQueryOpts` gains a `lostReasonIsNull` flag used by the scanner's phase 2 query; successful finalize clears `lostReason` so a recovered row can leave the Unavailable tab.
- `queryLibrary` now returns an `fsExists` flag per row via LEFT JOIN, and the file-list fetcher primes the per-fileId fs URI cache. List-row `useFsFileUri` hooks no longer fan out into one SELECT + `RNFS.stat` per visible row.
- `queryLibrary` now returns an `isFavorite` flag per row via LEFT JOIN, and the file-list fetcher primes the per-fileId favorites cache. List-row `useIsFavorite` hooks no longer fan out into one `SELECT FROM file_tags` per visible row.
- Recognize files by their magic bytes instead of trusting a misleading filename extension, so a `.heic`-named file that's actually JPEG is identified as JPEG everywhere `type` is surfaced.
- Detect AVI, MKV, FLAC, OGG, AIFF, 7z, bzip2, xz, RAR, ZIP, and gzip from magic bytes so files with missing or wrong extensions still resolve to the correct MIME instead of `application/octet-stream`.
- `ServiceScheduler.triggerNow()` no longer drops requests that arrive while a tick is running — the request defers to fire immediately after the in-flight tick completes.
- Fixed iOS suspend-time races that could leave an upload, sync-up, download, import, thumbnail, or share-sheet add half-applied.
- Reduced battery use during idle gallery viewing by skipping thumbnail-scanner work for files whose originals aren't yet downloaded and slowing the scanner's polling cadence after several quiet ticks.
- Thumbnail generation is now faster and uses less memory, especially when processing many images at once.
- The thumbnail scanner now self-heals files whose recorded type disagrees with their actual content: the file is renamed on disk and the record updated, so other devices receive the fix on the next sync.
- The thumbnail scanner now consults a `thumbnailableTypes` allowlist declared by each adapter, skipping formats the platform can't decode (proprietary RAW, JPEG XL, PSD, SVG, HEIC sequence, TIFF on mobile) instead of retrying on every cold start.

## 0.0.14 (2026-05-12)

### Fixes

- Fixed an issue where sync-down dropped events when a same-millisecond cluster of indexer events spanned a batch boundary.

## 0.0.13 (2026-05-07)

### Features

- Add `files.getByNameInDirectoryPath` facade method, `uploader.currentBatch` introspection, and `APP_META` config constant.
- Add `directoryId` option to `files.createMany` / `insertManyFiles` to file inserted records into a directory atomically.

## 0.0.12 (2026-05-04)

### Fixes

- Upload status pill now reflects the current upload batch instead of library-wide totals, so the percent actually advances during uploads.
- Treat iOS `inactive` AppState as a foreground sub-state (per Apple's docs) so SWR data fetches keep running through transient interruptions like notification banners and Face ID prompts instead of pausing.
- Made iOS foreground/background event handling more deterministic by centralizing AppState reading and emitting transitions in a single fixed order.

## 0.0.11 (2026-05-03)

### Fixes

- Fixed an iOS crash that could occur when the app was suspended while a database operation was in flight.

## 0.0.10 (2026-05-02)

### Fixes

- Fixed iOS RunningBoard 0xDEAD10CC crashes by releasing the background-task assertion before the suspension wind-down, and removed the now-unused DB drain/close pipeline (DELETE-mode SQLite handles uncleanly-suspended connections without intervention).

## 0.0.9 (2026-05-02)

### Fixes

- Made the log appender's stop non-blocking and moved scheduler pause/abort before suspend pre-work, so iOS suspension no longer stalls on a DB flush behind still-ticking services.
- Made the import scanner and thumbnail scanner exit fast on suspend abort even when a large file is mid hash, copy, or thumbnail generation.

## 0.0.8 (2026-05-01)

### Fixes

- Fixed iOS background-transition crashes caused by races in SQLite handle teardown and query pile-up at the suspend boundary.
- Made the remote log forwarder's stop non-blocking and skipped its ticker entirely when no remote endpoint is configured, so iOS suspension no longer waits on an in-flight log POST.
- Tightened the iOS background-suspension cleanup budget and added a self-deadline to background tasks so cleanup completes inside the task's allotted wake window instead of racing iOS's expiration callback.
- Fixed an issue where the app could be stuck on the onboarding screen for a signed-in user until it was minimized and reopened.
- Made the upload manager's suspend non-blocking so iOS suspension completes faster when the upload loop is mid-iteration.

## 0.0.7 (2026-04-30)

### Features

- Stop LogForwarder HTTP shipping ticker on suspend so it doesn't compete with the DB drain.
- Add `onForegroundActive` optional hook to `createSuspensionManager`. Fires synchronously on every `setAppState('foreground')` call, including no-op calls — covers the case where the manager is already resumed (e.g. by a BG task) and the user subsequently foregrounds, where `onAfterResume` does not fire.

### Fixes

- Preserve the sync gate across suspension aborts so it stays up until sync actually completes.

## 0.0.6 (2026-04-29)

### Features

- `runCacheEviction` now accepts an `AbortSignal` and checks it between batches and between rows, so iOS suspension can drain the loop cleanly before the DB gate closes.
- SlotPool.acquire() and SlotPool.withSlot() accept an optional AbortSignal so cancelled waiters release their queue position immediately. downloads.downloadFile() now registers the entry synchronously before the first DB read so cancel() arriving during initial metadata lookup is honored.
- `runOrphanScanner` now accepts an `AbortSignal` and checks it between batches and between rows, so iOS suspension can drain the loop cleanly before the DB gate closes.
- createSuspensionManager owns BG-task lifecycle via setAppState, registerBackgroundTask, releaseBackgroundTask, and getRunningBackgroundTaskIds; background work uses a native AbortController so signal.aborted cancels the poll loop at any await boundary.
- Add `queryTrashedCachedFiles` and `queryNonCurrentCachedFiles` DB ops, the matching `app.fs.trashedCachedFiles` and `app.fs.nonCurrentCachedFiles` facade methods, and the `FS_EVICTABLE_MIN_AGE_NON_CURRENT` config to back the new eviction pre-passes.
- Add isAbortError(e) and getErrorMessage(e) helpers at @siastorage/core/lib/errors for consistent handling of abort signals (DOMException and Error name='AbortError' variants) and error-message extraction across packages.
- Added downloads.downloadFromShareUrl(id, url) and removed register, update, remove, acquireSlot, releaseSlot from the public downloads API — the share-URL flow now runs entirely inside the downloads namespace with the same cancel() / cancelAll() semantics and abortable slot-queue waits as downloadFile().
- Imported files are evictable from the local cache as soon as they're uploaded, instead of after the standard 1-day LRU grace.
- A brief toast appears when imported files replace existing ones as new versions.
- Added optional log forwarding under Settings → Advanced — every log entry is sent as NDJSON to a user-supplied HTTP endpoint with optional Bearer auth, and resumes from a saved cursor after offline gaps.
- Upgraded react-native-sia to 0.13.21: shard-based upload progress and a pull-based SDK download handle.
- Add shares namespace to AppService facade for resolving, previewing, pinning, and creating share URLs.
- Cache eviction now runs three passes: trashed files that have already been backed up are evicted immediately, superseded file versions past `FS_EVICTABLE_MIN_AGE_NON_CURRENT` (default 1 hour), then LRU only while the cache is over `FS_MAX_BYTES`. Thumbnails of current files are never evicted, and local-only files (no indexer object) are never evicted in any pass.
- SlotPool.acquire() accepts { priority, maxQueueDepth } options. Lower priority numbers are served first; same-priority waiters are LIFO; when maxQueueDepth is set, inserting past that many same-priority waiters evicts the oldest with AbortError.

### Fixes

- Pause uploads and the photo import scanner while the initial library sync is in progress, so sync-down isn't competing with the upload pipeline for the JS thread and the database.
- Add raceWithTimeout helper and fix a pending-timer leak in the suspension manager's phase 4 DB drain.
- Consolidate active-record filter helpers into a single `buildRecordFilter` with explicit opt-in flags; no behavior change.
- Exclude encrypted metadata and signature columns from default object queries; full objects are loaded on demand for upload and download paths.
- Library and device stat counts now match the visible library, excluding superseded file versions and thumbnails of files no longer in the library.
- Extend the suspension manager with phase 4/5 timing and a time-boxed db.close(), add UploadManager.getDiagnostics() and SuspensionAdapters.uploader.getDiagnostics for suspend-time snapshots, and make AppService.optimize() also run wal_checkpoint(PASSIVE) and return { walFrames, checkpointed, busy }.
- Scheduler-driven services that hold a DB handle now accept an AbortSignal so workers exit at loop boundaries before the suspension gate closes.
- Resolve directories and tags in bulk during sync-down, replacing per-row lookups with a single SELECT and a bulk INSERT OR IGNORE per batch. Significantly speeds up large initial syncs.
- Sync-down now applies all of each batch's database writes (files, objects, directories, tags, current-version) in a single transaction, so a mid-batch failure rolls back cleanly and the same batch retries on the next sync cycle. Filesystem cleanup and cache invalidations still run after the transaction commits.
- Sync-up metadata progress now accumulates across batches instead of being overwritten by the current batch size on each tick, so the status sheet counts up smoothly toward the total instead of stalling at the batch size.

## 0.0.5 (2026-04-17)

### Features

- Add debounced cache invalidation API to SWR cache helpers. Batch upload operations now use single bulk invalidation instead of per-item cascades.
- Split import scanner into two targeted queries and add BackoffTracker for exponential backoff on transiently-failing files.
- Add import status screen showing files in retry backoff and permanently lost files.
- Add `createSuspensionManager` with dependency-injected adapters for scheduler, uploader, and DB lifecycle.

### Fixes

- Distinguish temporarily unavailable assets from permanently deleted ones in the import scanner.
- Filter out files without hashes at the SQL level in upload manager polling.

## 0.0.4 (2026-04-13)

### Features

- Exclude slabs from default object queries for faster reads. Add getForFileWithSlabs for callers that need slab data.

### Fixes

- Add operation-level batching for unbounded SQL queries (auto-purge, delete lost files, delete directory) to keep memory bounded and yield to the event loop between batches.
- Standardized DB operation naming for consistency and clarity.
- Standardized and fixed SQL filters across file queries.

## 0.0.3 (2026-04-06)

### Features

- Batch sync-down processing replaces per-event DB lookups with bulk reads and writes, significantly improving initial sync speed.
- Add bulk file record operations for batch reads, upserts, tombstoning, and deletion by object IDs.
- Add file versioning support. Files with the same name and directory are treated as versions with the latest shown in the library. Moving or trashing a file operates on all versions.
- Add nested directory support with path-based tree structure and intermediate directory creation.
- Show a full-screen sync progress overlay when catching up with remote changes from other devices.

### Fixes

- Buffer log entries in memory and flush to the database every 2 seconds in a single transaction.
- Directory names, tag names, and file versioning are now case-sensitive. Search remains case-insensitive.
- Include tags and directory in file metadata during upload so other devices see the full folder and tag assignments immediately after sync-down.
- Trashing a file now cancels its pending upload, preventing stale upload entries from inflating progress calculations.
- Run PRAGMA optimize on startup, after sync, after bulk imports, and on a 60-second interval to keep SQLite query planner statistics fresh.
- Update default indexer URL from app.sia.storage to sia.storage.

## 0.0.2 (2026-03-10)

### Fixes

- Extract adapter implementations into reusable packages.
