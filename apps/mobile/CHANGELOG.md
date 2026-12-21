# Changelog

All notable changes to Sia Storage will be documented in this file.

## 1.15.2 (2026-12-21)

### Fixes

- A file another device put in a folder before you deleted, renamed or moved that folder on this phone follows the change when it arrives, instead of bringing the folder back at its old name.
- On a phone that keeps few of a large library's files, checking for files to upload no longer reads the whole library each time.
- Sorting the library by Date Added puts files added on your other devices at the time they were added there, instead of when they reached this phone.
- Reupload tapped before the app has connected uploads the file once it connects, instead of failing.
- Renaming a folder or a tag, or deleting a tag, no longer brings back an older version of a file, and renaming a file from its details screen renames every version.
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 1.15.2-rc.0 (2026-12-18)

### Fixes

- A file another device put in a folder before you deleted, renamed or moved that folder on this phone follows the change when it arrives, instead of bringing the folder back at its old name.
- On a phone that keeps few of a large library's files, checking for files to upload no longer reads the whole library each time.
- Sorting the library by Date Added puts files added on your other devices at the time they were added there, instead of when they reached this phone.
- Reupload tapped before the app has connected uploads the file once it connects, instead of failing.
- Renaming a folder or a tag, or deleting a tag, no longer brings back an older version of a file, and renaming a file from its details screen renames every version.
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 1.15.1 (2026-11-20)

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- A photo library import removes the copies of photos it has already uploaded as it goes, so it no longer fills the device and stops to wait for free space.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Backed-up files kept on the phone are removed once they have gone an hour unused, instead of after a day unused and only while the app held more than 4 GB, so the app frees space sooner.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- The photo viewer lets you swipe once its list of photos loads after a failed try, where it stayed on the opened photo until the app restarted.

## 1.15.1-rc.3 (2026-11-20)

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- A photo library import removes the copies of photos it has already uploaded as it goes, so it no longer fills the device and stops to wait for free space.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Backed-up files kept on the phone are removed once they have gone an hour unused, instead of after a day unused and only while the app held more than 4 GB, so the app frees space sooner.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- The photo viewer lets you swipe once its list of photos loads after a failed try, where it stayed on the opened photo until the app restarted.

## 1.15.1-rc.2 (2026-11-18)

### Fixes

- The app deletes copies of files its library has no record of, such as those an earlier version left behind after clearing local data, once a day while it is open, and Clear local files reports the space it actually freed and finishes much sooner on a large library. `fs.liveFileTypes` looks each id up by primary key, so its time no longer grows with the size of the library. `runOrphanScanner` takes `spareWrittenWithin`, reports `bytesFreed` and skips files being written, `fs.findOrphanedFileIds` takes `writtenSince`, `fs.filesBeingWritten()` lists the ids `writeFileData`, `adoptFile` and `copyFile` are writing, and `fs.removeFileByPath` returns the bytes it removed.
- Photos that finish uploading during an import are removed by the regular cache cleanup instead of staying on the device for a day, once their thumbnails are made, and scrolling past photos in the library no longer keeps their copies on the phone. Only opening, sharing or saving a file counts as using it. `fs.getFileUri` counts a read as a use only when passed `{ recordUse: true }`, and `fs.evictionCandidates` takes the thumbnail types to wait for.
- While the phone is charging, the app's background run clears space from cached copies first, then keeps going until imports, the photo library walk, library sync and metadata changes are done, and checks for library changes at least once, instead of stopping as soon as nothing is waiting to upload. Background runs also remove stranded local copies once a day, and stop early when the app cannot reach the network or nothing is moving, instead of holding the phone awake. `imports.activeCopies()` reports the import files being copied and the bytes copied so far, and the sync state counts finished sync-down runs in `syncDownRuns`.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- A photo library import removes the copies of photos it has already uploaded as it goes, so it no longer fills the device and stops to wait for free space.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Backed-up files kept on the phone are removed once they have gone an hour unused, instead of after a day unused and only while the app held more than 4 GB, so the app frees space sooner.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.
- The photo viewer lets you swipe once its list of photos loads after a failed try, where it stayed on the opened photo until the app restarted.

## 1.15.1-rc.1 (2026-11-05)

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The photo viewer lets you swipe once its list of photos loads after a failed try, where it stayed on the opened photo until the app restarted.

## 1.15.1-rc.0 (2026-11-04)

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- Cache eviction and Clear local files finish when some files cannot be deleted, instead of retrying the same files until they are stopped. `fs.evictionCandidates`, `fs.nonCurrentCachedFiles` and `fs.trashedCachedFiles` take a cursor and return each row's `usedAt`.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- While uploads or sync keep changing the library, the grid's loading spinner clears once the next page arrives, where it could stay stuck until the app restarted. `useFileList` returns `isLoadingMore` and `useLoadMore` takes it in place of `data` and `isValidating`, and list reloads and `invalidateAll()` refreshes each run one at a time, with one more after for changes made meanwhile.
- The library grid, its counts and the photo viewer load faster in large libraries, for every sort order. `buildLibraryQueryParts` returns `indexedBy` clauses for reads over the whole library, and the name sort no longer moves files without a `nameSortKey` to the end.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The photo viewer lets you swipe once its list of photos loads after a failed try, where it stayed on the opened photo until the app restarted.

## 1.15.0 (2026-10-30)

### Features

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- The app now needs iOS 16.4 or later.
- While the app is holding the screen awake, the display now dims after a minute without a touch, instead of staying at full brightness the whole time. A tap brings it straight back.
- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Background uploads keep going when a newer copy of a file with the same name arrives while that file is still uploading.
- The app no longer crashes when it reopens its database while a query is still running, such as on a retry after a failed database update at startup.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- The app fits both iPhone Duo screens: the photo grid adds columns on the inner screen, sheets keep their buttons clear of the side status bar, and menus close when the phone folds or unfolds. Text, JSON and markdown files no longer start under the viewer's header, and keep their text size in landscape.
- Swiping left and right in a photo opened from Media moves only through the photos and videos the grid shows, and no longer stops on other files in the library such as `.xmp` sidecars.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Imports and syncs finish sooner on iPhone, and on Android file lists load sooner while one is running.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- New photos in the camera roll import again on phones where the check for new photos kept timing out.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Uploads and downloads move on from a stalled host within seconds, reach hosts that announce an IPv6 address, and no longer crash reading a file stored partly on a host the network stopped listing.
- Fixes an Android crash on the first network request after the app opens.
- The app no longer crashes while signing in.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Thumbnails no longer stall while the app checks the photo library for new photos.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Uploads no longer fail with "Cannot lower this object to a pointer".
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.
- The download button in the file viewer is larger, and shows when a download is starting, waiting behind other downloads, in progress with how much has arrived, or failed.

## 1.15.0-rc.4 (2026-10-29)

### Features

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- The app now needs iOS 16.4 or later.
- While the app is holding the screen awake, the display now dims after a minute without a touch, instead of staying at full brightness the whole time. A tap brings it straight back.
- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Background uploads keep going when a newer copy of a file with the same name arrives while that file is still uploading.
- The app no longer crashes when it reopens its database while a query is still running, such as on a retry after a failed database update at startup.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- The app fits both iPhone Duo screens: the photo grid adds columns on the inner screen, sheets keep their buttons clear of the side status bar, and menus close when the phone folds or unfolds. Text, JSON and markdown files no longer start under the viewer's header, and keep their text size in landscape.
- Swiping left and right in a photo opened from Media moves only through the photos and videos the grid shows, and no longer stops on other files in the library such as `.xmp` sidecars.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Imports and syncs finish sooner on iPhone, and on Android file lists load sooner while one is running.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- New photos in the camera roll import again on phones where the check for new photos kept timing out.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Uploads and downloads move on from a stalled host within seconds, reach hosts that announce an IPv6 address, and no longer crash reading a file stored partly on a host the network stopped listing.
- Fixes an Android crash on the first network request after the app opens.
- The app no longer crashes while signing in.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Thumbnails no longer stall while the app checks the photo library for new photos.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Uploads no longer fail with "Cannot lower this object to a pointer".
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.
- The download button in the file viewer is larger, and shows when a download is starting, waiting behind other downloads, in progress with how much has arrived, or failed.

## 1.15.0-rc.3 (2026-10-28)

### Features

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- The app now needs iOS 16.4 or later.
- While the app is holding the screen awake, the display now dims after a minute without a touch, instead of staying at full brightness the whole time. A tap brings it straight back.
- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Background uploads keep going when a newer copy of a file with the same name arrives while that file is still uploading.
- The app no longer crashes when it reopens its database while a query is still running, such as on a retry after a failed database update at startup.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- The app fits both iPhone Duo screens: the photo grid adds columns on the inner screen, sheets keep their buttons clear of the side status bar, and menus close when the phone folds or unfolds. Text, JSON and markdown files no longer start under the viewer's header, and keep their text size in landscape.
- Swiping left and right in a photo opened from Media moves only through the photos and videos the grid shows, and no longer stops on other files in the library such as `.xmp` sidecars.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Imports and syncs finish sooner on iPhone, and on Android file lists load sooner while one is running.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- New photos in the camera roll import again on phones where the check for new photos kept timing out.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Uploads and downloads move on from a stalled host within seconds, reach hosts that announce an IPv6 address, and no longer crash reading a file stored partly on a host the network stopped listing.
- Fixes an Android crash on the first network request after the app opens.
- The app no longer crashes while signing in.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Thumbnails no longer stall while the app checks the photo library for new photos.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.
- The download button in the file viewer is larger, and shows when a download is starting, waiting behind other downloads, in progress with how much has arrived, or failed.

## 1.15.0-rc.2 (2026-10-26)

### Features

- On Android, turning on Upload in the background in the menu keeps uploads going on Wi-Fi with the app in the background or the phone locked, with a notification while they run. `UploadManager.shardBytes` reports bytes sent to hosts as a file uploads, and the suspension manager gains `suspendUnlessBusy`, which suspends only when no background task is running.
- The app now needs iOS 16.4 or later.
- While the app is holding the screen awake, the display now dims after a minute without a touch, instead of staying at full brightness the whole time. A tap brings it straight back.
- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Background uploads keep going when a newer copy of a file with the same name arrives while that file is still uploading.
- The app no longer crashes when it reopens its database while a query is still running, such as on a retry after a failed database update at startup.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Downloads use less memory, since a large file is written straight to disk instead of passing through the app a piece at a time, and a download that is cancelled, as every download is when the app goes to the background, no longer leaves part of the file marked as on the phone. `DownloadLikeRef` gains an optional `writeToPath`, and `fileUriToPath` returns a path with a literal `%` as it is instead of throwing.
- A file that finishes downloading while the file list refreshes no longer shows as cloud only or goes back to queued, and the Transfers count drops a download once it finishes.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- The app fits both iPhone Duo screens: the photo grid adds columns on the inner screen, sheets keep their buttons clear of the side status bar, and menus close when the phone folds or unfolds. Text, JSON and markdown files no longer start under the viewer's header, and keep their text size in landscape.
- Swiping left and right in a photo opened from Media moves only through the photos and videos the grid shows, and no longer stops on other files in the library such as `.xmp` sidecars.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Imports and syncs finish sooner on iPhone, and on Android file lists load sooner while one is running.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- New photos in the camera roll import again on phones where the check for new photos kept timing out.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Uploads and downloads move on from a stalled host within seconds, reach hosts that announce an IPv6 address, and no longer crash reading a file stored partly on a host the network stopped listing.
- The app no longer crashes while signing in.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Thumbnails no longer stall while the app checks the photo library for new photos.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- Trash in the menu lists deleted files with how long until they are deleted for good, and puts them back or deletes them now. `useTrashEntries`, `useTrashCount` and `@siastorage/core/lib/trashText` give any app the same list and words.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.
- The download button in the file viewer is larger, and shows when a download is starting, waiting behind other downloads, in progress with how much has arrived, or failed.

## 1.15.0-rc.1 (2026-10-13)

### Features

- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- The app no longer crashes while signing in.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.

## 1.15.0-rc.0 (2026-10-13)

### Features

- Share link in a file's menu, in the selection bar and on the viewer's share button makes a link to one file or many that anyone can open on share.sia.storage, showing either the files' latest versions or the versions they have now, for a day, a week, 30 days or until revoked. Share Links in the menu lists every link on the account, where each can be copied, shared or revoked. This replaces Share link's one-day URL to a single file.

### Fixes

- VoiceOver and TalkBack read a name for the app's icon buttons and text fields, such as the Media, Files and Tags tabs, the viewer's Share and More buttons, and the search, folder, tag and indexer fields, and VoiceOver can reach the options in action sheets.
- Fixes a crash that could close the app right after it opens on Android.
- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- An import copy that ends as cancelled outside a suspension is retried at once the first time and backs off if it happens again, instead of leaving it and the files after it waiting ten minutes.
- Files being imported when the app goes to the background finish soon after it comes back, instead of waiting up to ten minutes.
- A file whose content is not the format its filename claims now imports and uploads normally instead of landing under Unavailable files. An edited raw photo is stored as the rendered JPEG it actually is, and named to match. `nameForType` in `@siastorage/core/lib/fileTypes` gives a name the extension its type implies.
- Picking an edited photo shows the format it will actually import as, rather than the format of the untouched original stored beside it.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- Upgraded react-native-sia to 0.15.3, which adds the sharing keys that share links are made with.
- Reduces the chance of a change being lost while the library is syncing.
- The database always uses write-ahead logging, and the journal mode setting under Advanced is removed.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Clear local files in Advanced settings moves a file's local copy back under the right extension instead of deleting it, and never deletes a copy that a file in the library still points at.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Renaming a file from its details takes one tap on Rename instead of two.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- The app no longer crashes while signing in.
- An imported photo carries the right format and filename from the moment it is picked, instead of correcting itself once the import finishes.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Files from your other devices now appear on a phone that went to the background while it was syncing them.
- Tapping a file that was already queued to download in the background now always downloads it. Thumbnails dropped from a long download queue no longer stay listed as queued on the Transfers screen, and load again after scrolling away from them and back.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.

## 1.14.2-rc.1 (2026-09-29)

### Fixes

- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Reduces the chance of a change being lost while the library is syncing.
- A file that is still downloading is no longer served as though it were complete, and a download that ends before the whole file arrives now fails instead of leaving a partial file behind.
- Log video playback failures so they can be diagnosed instead of failing silently.

## 1.14.2-rc.0 (2026-09-21)

### Fixes

- Downloading a file that would not fit on the device now shows a message up front instead of starting a download that fails partway through. This covers files you download from your library and files opened from a share link. Automatic downloads, like thumbnails and previews, skip the message and just don't download.
- Downloading a file now costs half the disk space it used to and no longer leaves a stray copy in the cache; files taken into local storage report a consistent sha256 hash across devices.
- Log video playback failures so they can be diagnosed instead of failing silently.

## 1.14.1 (2026-08-27)

### Fixes

- Clear local files now clears every backed-up file, instead of only those past the size and age thresholds.
- File download status updates more promptly when local copies are removed.
- Every screen shown before the library loads now has a settings menu in the top right for clearing local data, so a sign-in or a sync that will not finish can always be backed out of.
- Added the app version number to the top of the settings screen. Closes https://github.com/SiaFoundation/sia-storage-app/issues/778
- Signing in now continues to the recovery phrase screen when the indexer no longer has an account for the credentials saved on the device, instead of stopping with an error that reinstalling the app could not clear.
- Fixed the Support button not opening the email app on Android. Closes https://github.com/SiaFoundation/sia-storage-app/issues/693
- Fixed the app crashing when opening large videos.
- Fixed a crash when leaving fullscreen video on Android.
- A video now shows its thumbnail until you press play.

## 1.14.1-rc.0 (2026-08-25)

### Fixes

- Clear local files now clears every backed-up file, instead of only those past the size and age thresholds.
- File download status updates more promptly when local copies are removed.
- Every screen shown before the library loads now has a settings menu in the top right for clearing local data, so a sign-in or a sync that will not finish can always be backed out of.
- Added the app version number to the top of the settings screen. Closes https://github.com/SiaFoundation/sia-storage-app/issues/778
- Signing in now continues to the recovery phrase screen when the indexer no longer has an account for the credentials saved on the device, instead of stopping with an error that reinstalling the app could not clear.
- Fixed the Support button not opening the email app on Android. Closes https://github.com/SiaFoundation/sia-storage-app/issues/693
- Fixed the app crashing when opening large videos.
- Fixed a crash when leaving fullscreen video on Android.
- A video now shows its thumbnail until you press play.

## 1.14.0 (2026-08-14)

### Features

- Picking photos on Android now uses the system Photo Picker and imports them without any up-front copying, so large picks start instantly and use no extra storage before the import runs.
- Uploads are faster and use less battery, and the device stays cooler during long transfers.
- A folder receiving an import shows a banner with the in-flight file count that opens the imports list; the root Files view shows the same banner counting across all imports.
- Imports copy several files at once, so small files no longer wait behind one large file.
- The import detail screen adds file search.
- Imports show live progress with processed counts and byte totals.
- Imports stage instantly without upfront copying: each file is read only when its turn comes, and a mid-import kill resumes where it left off on next launch.
- Picked files appear in the imports list immediately, and the photo-library import sheet explains that files upload gradually in the background.
- Imports now say why they are waiting: imports paced behind uploads or low space show a wait badge with the live free-space or upload-backlog number, files sleeping out a retry backoff read Waiting to retry with a countdown, and the library status sheet names the cause.
- The new Imports screen lists imports most recently active first, with plain-language per-file failure reasons, retry for failed files, and cancel or remove from the detail screen. An open photo import with nothing left to copy reads Watching instead of Importing.
- Picking photos on iOS now imports directly from the photo library with no temporary copies, skips photos already imported into the destination, and shows a clear permission message for photos outside a limited photo access selection.
- The status line shows the uploading batch's total size next to the percentage.
- The app status sheet is now one navigable surface: the status pill opens it on the Status view, and Imports and import details open inside the same sheet from every entry point, with Done dismissing from any depth.
- The status sheet's Unavailable row opens a list of local files that went missing before they were uploaded, with remove and remove-all; the row hides when there are none.
- Upload speed is now shown while files upload, under the status row and at the top of the uploads list.
- The status sheet gains an Uploads view listing each file currently uploading or queued with its thumbnail, size, added date, and live progress.

### Fixes

- Fixed action menus to open at the appropriate height.
- Fix Android photo-library videos getting stuck importing forever; already-stuck items finish automatically after the update.
- Added a reset mechanism to the beta app.
- Imports read each file once, photo imports show live copy progress, and cancelling an import stops the copy immediately.
- The version shown in the menu now includes the build number, so any specific build can be identified exactly.
- Zero-byte files no longer stall uploads: imports refuse them with an "empty file" reason, and already-imported ones are marked lost instead of retrying forever.

## 1.14.0-rc.1 (2026-08-11)

### Features

- Picking photos on Android now uses the system Photo Picker and imports them without any up-front copying, so large picks start instantly and use no extra storage before the import runs.
- Uploads are faster and use less battery, and the device stays cooler during long transfers.
- A folder receiving an import shows a banner with the in-flight file count that opens the imports list; the root Files view shows the same banner counting across all imports.
- Imports copy several files at once, so small files no longer wait behind one large file.
- The import detail screen adds file search.
- Imports show live progress with processed counts and byte totals.
- Imports stage instantly without upfront copying: each file is read only when its turn comes, and a mid-import kill resumes where it left off on next launch.
- Picked files appear in the imports list immediately, and the photo-library import sheet explains that files upload gradually in the background.
- Imports now say why they are waiting: imports paced behind uploads or low space show a wait badge with the live free-space or upload-backlog number, files sleeping out a retry backoff read Waiting to retry with a countdown, and the library status sheet names the cause.
- The new Imports screen lists imports most recently active first, with plain-language per-file failure reasons, retry for failed files, and cancel or remove from the detail screen. An open photo import with nothing left to copy reads Watching instead of Importing.
- Picking photos on iOS now imports directly from the photo library with no temporary copies, skips photos already imported into the destination, and shows a clear permission message for photos outside a limited photo access selection.
- The status line shows the uploading batch's total size next to the percentage.
- The app status sheet is now one navigable surface: the status pill opens it on the Status view, and Imports and import details open inside the same sheet from every entry point, with Done dismissing from any depth.
- The status sheet's Unavailable row opens a list of local files that went missing before they were uploaded, with remove and remove-all; the row hides when there are none.
- Upload speed is now shown while files upload, under the status row and at the top of the uploads list.
- The status sheet gains an Uploads view listing each file currently uploading or queued with its thumbnail, size, added date, and live progress.

### Fixes

- Fixed action menus to open at the appropriate height.
- Fix Android photo-library videos getting stuck importing forever; already-stuck items finish automatically after the update.
- Added a reset mechanism to the beta app.
- Imports read each file once, photo imports show live copy progress, and cancelling an import stops the copy immediately.
- The version shown in the menu now includes the build number, so any specific build can be identified exactly.
- Zero-byte files no longer stall uploads: imports refuse them with an "empty file" reason, and already-imported ones are marked lost instead of retrying forever.

## 1.14.0-rc.0 (2026-07-29)

### Features

- Picking photos on Android now uses the system Photo Picker and imports them without any up-front copying, so large picks start instantly and use no extra storage before the import runs.
- A folder receiving an import shows a banner with the in-flight file count that opens the imports list; the root Files view shows the same banner counting across all imports.
- Imports copy several files at once, so small files no longer wait behind one large file.
- The import detail screen adds file search.
- Imports show live progress with processed counts and byte totals.
- Imports stage instantly without upfront copying: each file is read only when its turn comes, and a mid-import kill resumes where it left off on next launch.
- Picked files appear in the imports list immediately, and the photo-library import sheet explains that files upload gradually in the background.
- Imports now say why they are waiting: imports paced behind uploads or low space show a wait badge with the live free-space or upload-backlog number, files sleeping out a retry backoff read Waiting to retry with a countdown, and the library status sheet names the cause.
- The new Imports screen lists every import with plain-language per-file failure reasons, retry for failed files, and cancel or remove from the detail screen. An open photo import with nothing left to copy reads Watching instead of Importing.
- Picking photos on iOS now imports directly from the photo library with no temporary copies, skips photos already imported into the destination, and shows a clear permission message for photos outside a limited photo access selection.
- The status line shows the uploading batch's total size next to the percentage.
- The app status sheet is now one navigable surface: the status pill opens it on the Status view, and Imports and import details open inside the same sheet from every entry point, with Done dismissing from any depth.
- The status sheet's Unavailable row opens a list of local files that went missing before they were uploaded, with remove and remove-all; the row hides when there are none.
- The status sheet gains an Uploads view listing each file currently uploading or queued with its thumbnail, size, added date, and live progress.

### Fixes

- Fix Android photo-library videos getting stuck importing forever; already-stuck items finish automatically after the update.
- Imports read each file once, photo imports show live copy progress, and cancelling an import stops the copy immediately.
- The version shown in the menu now includes the build number, so any specific build can be identified exactly.

## 1.13.4 (2026-06-26)

### Fixes

- Fix a white screen on launch on some 32-bit Android devices by restoring the 32-bit ARM build.
- Periodically reclaim account storage left behind by deleted files. A background task calls the indexer's prune endpoint about once a day (and on app start/foreground, throttled).
- Fix the custom indexer field clearing itself as you typed, and lock the protocol to https. The URL field now shows a fixed `https://` prefix so you only enter the host, and any pasted protocol is stripped.
- Moving or permanently deleting a file now affects its entire version history, not just the current version, so older versions no longer get left behind in the original folder.
- Automatic photo sync now detects new photos by what the system actually added to your library instead of inferring from photo dates. Photos that arrive with an old date — saved, AirDropped, or synced from another device or iCloud — and photos with no capture date on Android are no longer missed.
- Faster, more reliable Sia transfers: large downloads now ramp up and route around slow hosts to cut latency, transfer concurrency adapts to network conditions, and crashes under heavy parallel load are fixed.
- Exclude thumbnails from the file count in the status line. "Encrypting N files" / "Uploading N files" / "Importing N files" now count only real files, not the thumbnails generated alongside them. Thumbnails still upload — when only thumbnails remain, the status line keeps showing the state without a number.
- Catching up a large library after sign-in no longer re-uploads metadata for files that already match the server, so the initial sync settles faster and uses less network.

## 1.13.3 (2026-06-11)

### Fixes

- Android now has a "Save to device" option in the file actions menu. It opens the system folder picker so you can choose where the file is saved — the Android share sheet has no built-in save target like the iOS "Save to Files" option.

## 1.13.2 (2026-06-10)

### Fixes

- Generate photo and video thumbnails natively, so rotated photos preview upright across formats and platforms.

## 1.13.1 (2026-06-05)

### Fixes

- Added import photo library and add files buttons to the library empty state, defaulted to media tab, and reordered tab bar
- Photo and video thumbnails now appear immediately from your device's photo library while files are still importing, instead of a blank placeholder until each file finishes copying.
- File sizes now reflect the real file length. The size read at import is often wrong on Android; it's corrected to the real on-disk size after copy, then again from the size the SDK reports when the upload finishes, and any already-wrong sizes heal as files sync down.
- Improved recovery phrase onboarding with softer tone, distinct new vs returning user experience, and fixed 24-word placeholder
- Removed onboarding finished screen and moved app initialization directly into the recovery phrase and sign-in flows
- The launch sync screen now stays hidden when it detects a catch-up is mostly file migrations rather than new files, so returning users don't wait through it.
- Overhauled onboarding welcome screen with logo and direct sign-in flow

## 1.13.0 (2026-05-21)

### Features

- User-initiated file imports (document picker, photo picker, camera, share extension) now show a progress modal that stays open until every file is fully copied. Previously, large imports could be interrupted by the user closing the app, leaving incomplete files in the library.

### Fixes

- Photo archive sync no longer re-imports photos already in your library, including ones uploaded from another device or restored by re-syncing this device.
- Upgrade `react-native-sia` to 0.14.0.
- Picker imports copy files in parallel (up to 4 at a time, bounded by total bytes in flight) instead of one at a time. Cloud sources like Google Drive in particular finish significantly faster.
- Fixed iCloud-only photos failing to preview in the file viewer with a "No suitable image URL loader" error. The file viewer now pulls them from iCloud on demand when opened.
- Fixed an upload race that could leave some files unsynced. Helps with https://github.com/SiaFoundation/sia-storage-app/issues/688.
- Fixed an issue where file status indicators showed a "Database is suspended" error after the app was backgrounded during an upload or download.
- Fixed picker imports occasionally getting permanently marked as "File unavailable" right after a successful import. The import scanner could race the background copy and mark just-inserted placeholders lost before their bytes had landed.
- Imports finish faster — the import scanner now drains pending hashes back-to-back instead of waiting 3 seconds between batches of 20.
- Redesign the initialization error screen with clearer recovery options: restart, clear and re-sync local data, email the team, and a separated clear-and-sign-out at the bottom. Pre-onboarding the recovery options collapse to a single "Clear local data" action.
- `queryLibrary` now returns an `fsExists` flag per row via LEFT JOIN, and the file-list fetcher primes the per-fileId fs URI cache. List-row `useFsFileUri` hooks no longer fan out into one SELECT + `RNFS.stat` per visible row.
- Recognize files by their magic bytes instead of trusting a misleading filename extension, so a `.heic`-named file that's actually JPEG is identified as JPEG everywhere `type` is surfaced.
- Picker imports no longer race the scanner's orphan branch during the initial INSERT, preventing files that copied successfully from being marked with a stale "lost" reason.
- Many more file types are now recognized — including AVI, MKV, and WebM videos; FLAC, OGG, Opus, AIFF, and Voice Memos (CAF) audio; and BMP, AVIF, and HEIC Live Photo images.
- The library status sheet's upload progress section now notes when its size totals exclude files still pending import.
- Fixed iOS suspend-time races that could leave an upload, sync-up, download, import, thumbnail, or share-sheet add half-applied.
- YAML, TOML, and common source-code files (Python, TypeScript, Ruby, Go, Rust, shell scripts, and others) now open in the text viewer instead of falling back to "Preview not supported".
- Reduced battery use during idle gallery viewing by skipping thumbnail-scanner work for files whose originals aren't yet downloaded and slowing the scanner's polling cadence after several quiet ticks.
- Thumbnail generation is now faster and uses less memory, especially when processing many images at once.
- The thumbnail scanner now self-heals files whose recorded type disagrees with their actual content: the file is renamed on disk and the record updated, so other devices receive the fix on the next sync.
- Files in formats the platform can't decode (proprietary camera RAW, JPEG XL, PSD, HEIC sequence, MKV and WebM on iOS, WMV, FLV, OGV, MIDI, WMA) now show the "Preview not supported" panel instead of routing to a viewer that silently fails to render.

## 1.12.1 (2026-05-12)

### Fixes

- Fixed an issue where the splash could get stuck on "Getting things ready..." after a resync until the app was suspended and reopened.

## 1.12.0 (2026-05-08)

### Features

- Improved file detail discoverability in the viewer with a clearer info icon toggle, tappable title, inline tag management, and a rename sheet for the file name. Closes https://github.com/SiaFoundation/sia-storage-app/issues/532

### Fixes

- Fixed a brief upward bounce of the file viewer at the bottom of the screen when dismissing it with a hard downward flick.
- Fixed a brief "File unavailable" flash that appeared in the file viewer right after a Photos-library import finished hashing, while the asset was still resolving against iCloud.
- Fixed right-side header buttons sitting higher than left-side icons across all standard headers
- Tapping a file status icon now shows a toast with the status label and error details. Fixed status pill alignment with the Select button in the library header. Closes https://github.com/SiaFoundation/sia-storage-app/issues/538
- Status toasts now wrap multi-line, dismiss on tap, and stay longer for errors.
- Fixed videos in importing state not loading in the file viewer by falling back to the asset's content URI when the local file URI is unavailable. Closes https://github.com/SiaFoundation/sia-storage-app/issues/536

## 1.11.8 (2026-05-07)

### Fixes

- Fixed Android photo access showing "No access" after granting "Allow all" in system Settings.
- Fixed an issue where importing files with spaces (or other special characters) in their names would fail silently. Closes https://github.com/SiaFoundation/sia-storage-app/issues/610
- SWR-driven UI now refreshes when the app returns to the foreground, so changes that happened while backgrounded (uploads completing, permission toggles, etc.) show up immediately on return.
- Keep the screen awake while the initial library sync and the photo library import are running, so the device doesn't lock mid-progress.
- Tapping "Photo access" on a fresh install now prompts for permission directly instead of opening to a Settings page with no Photos row.
- Auto-imported photos reliably land in the configured Media folder, even if iOS suspends the app mid-import.
- Photo sync places every imported file in the configured Media folder regardless of type.

## 1.11.7 (2026-05-04)

### Fixes

- Fixed an issue where the bottom toolbar and upload button could be obscured by the Android system navigation bar on devices with 3-button navigation. Closes https://github.com/SiaFoundation/sia-storage-app/issues/546

## 1.11.6 (2026-05-04)

### Fixes

- Upload status pill now reflects the current upload batch instead of library-wide totals, so the percent actually advances during uploads.
- Treat iOS `inactive` AppState as a foreground sub-state (per Apple's docs) so SWR data fetches keep running through transient interruptions like notification banners and Face ID prompts instead of pausing.
- Made iOS foreground/background event handling more deterministic by centralizing AppState reading and emitting transitions in a single fixed order.
- Status pill no longer flashes "Online and synced" between upload batches; it reads "Importing N files" while work is pending.
- Upload status reads "Encrypting N files" before the first shard uploads.

## 1.11.5 (2026-05-03)

### Fixes

- Fixed an iOS crash that could occur when the app was suspended while a database operation was in flight.

## 1.11.4 (2026-05-02)

### Fixes

- Reduced background CPU and database load by pausing SWR revalidation while the app isn't foreground-active; data refreshes automatically on return to foreground.
- Fixed iOS RunningBoard 0xDEAD10CC crashes by releasing the background-task assertion before the suspension wind-down, and removed the now-unused DB drain/close pipeline (DELETE-mode SQLite handles uncleanly-suspended connections without intervention).
- Reduced background CPU usage on iOS by deferring import, orphan, eviction, and photo archive scans during BGAppRefreshTask wakes (where iOS still enforces the 80%-CPU-over-60s monitor with no requiresExternalPower opt-out); they still run during longer BGProcessingTask wakes.

## 1.11.3 (2026-05-02)

### Fixes

- Made the log appender's stop non-blocking and moved scheduler pause/abort before suspend pre-work, so iOS suspension no longer stalls on a DB flush behind still-ticking services.
- Made the import scanner and thumbnail scanner exit fast on suspend abort even when a large file is mid hash, copy, or thumbnail generation.

## 1.11.2 (2026-05-01)

### Fixes

- Fixed iOS background-transition crashes caused by races in SQLite handle teardown and query pile-up at the suspend boundary.
- Made the remote log forwarder's stop non-blocking and skipped its ticker entirely when no remote endpoint is configured, so iOS suspension no longer waits on an in-flight log POST.
- Removed a burst of database queries that fired on every resume from background.
- Tightened the iOS background-suspension cleanup budget and added a self-deadline to background tasks so cleanup completes inside the task's allotted wake window instead of racing iOS's expiration callback.
- Fixed an issue where the app could be stuck on the onboarding screen for a signed-in user until it was minimized and reopened.
- Made the upload manager's suspend non-blocking so iOS suspension completes faster when the upload loop is mid-iteration.

## 1.11.1 (2026-04-30)

### Fixes

- Background tasks now run only while the device is charging, fixing iOS CPU crashes during overnight uploads.
- SWR refetches now mirror app foreground state — paused while in background (including during BG-task wakeups), enabled when the user is using the app.
- Bump react-native-sia to 0.13.22.
- Cache eviction during background tasks now waits 30 seconds before starting and runs only inside the longer iOS background processing task — the 30-second app-refresh wake stays focused on upload polling, and the longer wake gives the upload manager time to spin up before the scanner competes for the JS thread and database.
- Hold off thumbnail generation, metadata sync-up, and new-photo ingestion for the full initial sync window so the library finishes catching up before background work resumes.
- Stop LogForwarder HTTP shipping ticker on suspend so it doesn't compete with the DB drain.
- Stop running the orphaned-file cleanup scan in the background and at startup; it now runs only from Settings → Advanced → Clear local files.

## 1.11.0 (2026-04-29)

### Features

- Split "Reset application" into two actions: `resetLocalDataAndResync` keeps the user signed in and re-downloads their library from the indexer, and `resetLocalDataAndSignOut` wipes everything and returns to onboarding.
- Added a developer setting to clear the local file cache.
- Added a Community section in Settings linking to the Sia website, Discord, X, GitHub, and support email.
- Grouped destructive account actions into a Danger zone at the bottom of Settings: Clear local data and resync, Clear local data and sign out, and Delete account. Closes https://github.com/SiaFoundation/sia-storage-app/issues/545
- Consolidated account, storage, photo sync, and stay-awake settings onto the main Settings page instead of nested sub-screens.

### Fixes

- Archive sync loading icon now spins.
- Tapping a file now takes precedence over in-flight thumbnail downloads, so user-initiated downloads start immediately even under heavy background thumbnail activity.
- Disabled WAL journaling by default while we resolve remaining iOS background reliability issues and finish the Files app integration. WAL can still be re-enabled under Settings → Advanced → Database.
- Cache eviction now runs when the app resumes from suspension, in addition to cold launch and background fetch.
- File viewer controls now start out visible on file open. Closes https://github.com/SiaFoundation/sia-storage-app/issues/534
- Fixed Android back button navigating to the folder list instead of closing the file viewer. Closes https://github.com/SiaFoundation/sia-storage-app/issues/533
- On Android, opening the camera, photo picker, share sheet, or anything else that suspends the app no longer triggers a suspension manager lifecycle. The suspension manager is now iOS-only.
- Fixed an issue where files imported on this device could get stuck on "Press to download" after their local cache copy was evicted.
- Fixed photo import folder dropping the slash when set to a nested path like `Media/iOS Sync`, which previously caused photos to land in a flattened `MediaiOS Sync` folder at the root.
- Fixed an Android-only issue where photos from the camera or picker could fail to import when the app was resuming.
- Fixed a blank screen when opening a shared file link from another app.
- Fixed file viewer showing "no slabs" error for failed uploads instead of the local copy. Closes https://github.com/SiaFoundation/sia-storage-app/issues/535
- Reduced iOS background crashes that could occur while the app was being suspended.
- Reduced iOS crashes that could occur when the app's background work ran long.
- Reduced iOS crashes that could occur while a photo scan or download was running when the app was suspended.
- Replaced the Sia logo button in the top-left of the library with a standard menu icon, making it clearer how to open Settings.
- Library status sheet now opens with a one-line activity indicator ("Online and synced", "Syncing metadata from indexer", "Uploading files", etc.) driven by the same hook as the toolbar status pill. Connectivity issues surface inline on that row with a Reconnect shortcut when the indexer is unreachable, replacing the separate banner. The redundant Sync metadata section has been removed.
- Redesigned the library status sheet: library size and counts now lead, connectivity issues surface as a top banner only when offline or unreachable, and sync metadata moved to the bottom. Renamed "Lost" files to "Unavailable" in both the sheet and the Import screen.
- Mobile uploads now use the platform's native `ReadableStream` with a BYOB file reader instead of a JS polyfill.
- Pause uploads and the photo import scanner while the initial library sync is in progress, so sync-down isn't competing with the upload pipeline for the JS thread and the database.
- Show an alert with an "Open Settings" button when camera or photo library permission is permanently denied.
- Re-importing a photo that was previously deleted now reliably succeeds instead of silently failing. Closes https://github.com/SiaFoundation/sia-storage-app/issues/594
- A brief toast appears when imported files replace existing ones as new versions.
- Added optional log forwarding under Settings → Advanced — every log entry is sent as NDJSON to a user-supplied HTTP endpoint with optional Bearer auth, and resumes from a saved cursor after offline gaps.
- Removed the Hosts list and map from Settings. Host information is no longer shown as a browsable list; individual file shard locations remain visible in file details.
- Upgraded react-native-sia to 0.13.21: shard-based upload progress and a pull-based SDK download handle.
- Moved Import and Logs under a single Advanced screen reachable from Settings.
- Redesigned the Settings menu with a modern iOS inset-grouped card style. Section headers now appear as uppercased captions above rounded cards; rows show a chevron to indicate tapping will open another screen.
- Cancelling a share-link download now stops it reliably, matching the behavior of regular file downloads.
- Clearer startup and sync progress copy; sync screen shows only the percent bar without a file-count line.
- Library and device stat counts now match the visible library, excluding superseded file versions and thumbnails of files no longer in the library.

## 1.10.0 (2026-04-17)

### Features

- Add import status screen showing files in retry backoff and permanently lost files.

### Fixes

- Add debounced cache invalidation API to SWR cache helpers. Batch upload operations now use single bulk invalidation instead of per-item cascades.
- Added a Delete Account entry in the Menu that opens the sia.storage account page where account deletion is performed.
- Distinguish temporarily unavailable assets from permanently deleted ones in the import scanner.
- Fixed a bug where missing files on iOS were not detected, blocking photo import and upload.
- File counts in the status sheet now include files pending import.
- Fixed background suspension draining services cleanly instead of rejecting their queries.
- Added a Help section in the Menu with links to Support, Report Content, Terms of Service, and Privacy Policy on sia.storage.

## 1.9.5 (2026-04-13)

### Fixes

- Exclude slabs from default object queries for faster reads. Add getForFileWithSlabs for callers that need slab data.
- Fixed background crashes (iOS 0xdead10cc) caused by SQLite file locks held during app suspension. The database now gates queries, drains in-flight operations, and checkpoints the WAL before closing.
- Fixed camera capture requesting photo library permission instead of camera permission.
- Fixed an issue where fresh installs would loop back to the welcome screen after completing onboarding.

## 1.9.4 (2026-04-09)

### Fixes

- Updated iOS permission purpose strings with detailed descriptions and concrete examples to comply with App Store Guideline 5.1.1(i). Removed unused photo library write permission.

## 1.9.3 (2026-04-08)

### Fixes

- Fixed iOS killing the app when backgrounded by closing the database connection before suspension to release SQLite WAL file locks.
- Raised general indexer connection timeouts to 20 seconds and registration timeout to 60 seconds to accommodate slower indexer cold starts.

## 1.9.2 (2026-04-07)

### Fixes

- Fixed app reset failing on upgrade when the database had not yet been created at the app group container path.

## 1.9.1 (2026-04-07)

### Fixes

- Fixed production builds using the dev app group container, causing a black screen on launch.

## 1.9.0 (2026-04-06)

### Features

- One-shot archive sync walks the photo library as a tight async loop with a modal showing scan progress. Import status icons distinguish queued vs active imports, and the library status sheet shows totals and sync progress.
- Add file versioning support. Files with the same name and directory are treated as versions with the latest shown in the library. Moving or trashing a file operates on all versions.
- File and folder lists now sort names naturally, so "file2" comes before "file10".
- Add nested folder browsing with breadcrumbs, subdirectory rows, subfolder creation, and tree navigation in the move-to-folder sheet.
- Files now appear in the library immediately when importing, with a "Processing" indicator while copying and hashing completes in the background.
- Show a full-screen sync progress overlay when catching up with remote changes from other devices.

### Fixes

- Added library size, usage, and storage details with descriptions to the indexer settings screen.
- Added TIFF file type support and excluded TIFF files from thumbnailing.
- Buffer log entries in memory and flush to the database every 2 seconds in a single transaction.
- Batch sync-down processing replaces per-event DB lookups with bulk reads and writes, significantly improving initial sync speed.
- Deferred cache invalidation during sync-down batch processing to avoid React re-render depth limits with large batches.
- Skip thumbnail scanning during sync-down since we don't yet know which thumbnails already exist.
- Directory names, tag names, and file versioning are now case-sensitive. Search remains case-insensitive.
- File viewer shows photos and videos from the media library for archive placeholders that haven't been imported yet.
- Fixed action sheet icons appearing vertically off-center relative to their text labels.
- Fixed batch upload progress not updating until after file data finished streaming to the network.
- Fixed duplicate SwitchIndexer screen name warning in navigation.
- Fixed manage tags and move to folder sheets not opening from file actions in some screens.
- Reduced native bridge calls when resolving file URIs.
- Fixed iOS out-of-memory crashes when hashing large files by patching react-native-fs to stream in 64KB chunks instead of loading the entire file into memory.
- Fixed label width clipping on narrow Android devices by using maxWidth instead of fixed width.
- Fixed exported logs missing structured data fields like taskType, invocationId, and filesRemaining.
- Fixed old photos appearing in recent sync after iOS background processing.
- Added forced version reset mechanism to auto-wipe local data on version upgrades.
- Pause uploads when account storage is full and automatically resume when space becomes available.
- Removed the unused QuickCrypto fallback path and the debug hash comparison screen.
- Duplicate detection during import now ignores trashed and deleted files.
- Import status icons distinguish queued, active, and failed imports. Library status sheet shows pending import count and active upload progress.
- Moved iOS database, file cache, and keychain items to app group shared container for extension support.
- Enabled WAL journal mode for the database.
- Run PRAGMA optimize on startup, after sync, after bulk imports, and on a 60-second interval to keep SQLite query planner statistics fresh.
- Surface errors from orphan and eviction scanners instead of swallowing them, and don't mark scans as successful when they fail.
- Display remaining app storage and show 'No app limit' when the storage limit is set to the max int64 value.
- Fixed concurrent orphan and eviction scans when multiple background tasks resume simultaneously.
- Skip heavy one-shot scanners in background tasks when the app is in the foreground.
- Eliminated a redundant file copy when importing via the document picker, halving import time for large files.
- Log a warning when database queries take longer than 500ms.
- Standardized skip conditions with debug logging across all periodic services.
- Removed synchronous file system calls used for log export.
- Raised cache eviction threshold from 1 GB to 4 GB and reduced minimum file age from 7 days to 1 day.
- Upgraded react-native-sia to 0.13.15, adding Account.remainingStorage and PinnedObject.encodedSize() APIs.
- Upgraded react-native-sia to 0.13.18.

## 1.8.2 (2026-03-18)

### Fixes

- Improved upload performance by parallelizing the save phase, batching state updates, and reducing progress-driven re-renders.
- Fixed significant lag caused by synchronous file system calls blocking the JS thread during background operations.
- The upload progress bar now shows for large files. It was previously hidden until the final slab.
- Upload progress now advances smoothly for multi-slab uploads.
- Fixed an issue where the wrong thumbnail could briefly display before the actual thumbnail was computed.
- Optimized thumbnail generation to decode each image fewer times using a batch adapter with size cascading and concurrent file processing.
- Reduced unnecessary gallery re-renders by debouncing cache invalidation and fixing memo comparators.

## 1.8.1 (2026-03-10)

### Fixes

- Replaced synchronous Expo FS calls with async RNFS APIs in hot-path file operations to reduce JS thread blocking.
- Empty folder and tag lists now show create buttons to quickly get started.
- Extract adapter implementations into reusable packages.
- The favorites system tag now displays a heart icon in the tags grid and screen header.
- Fixed Android auth browser closing with error due to background network restrictions killing SDK poll.
- Fixed Android expo-sqlite NullPointerException crashes by automatically recovering the database connection.
- Auto-capitalize folder and tag name inputs to "words" mode.
- Redesigned multi-select bar with count on the left and dynamic overflow action icons. Download and upload actions only appear when applicable. Consistent action labels across single and multi-select menus.
- Exit selection mode after completing bulk actions like move to folder or tag.
- Fixed keyboard briefly flashing when opening sheet modals by using the modal's onShow callback for input focus.
- Fixed maximum update depth exceeded error during photo sync caused by unstable SWR effect dependencies.
- Fixed noisy error logs from ph:// and content:// URIs during photo sync, and added MIME re-detection from local file when initial detection returns octet-stream.
- Fixed sheet overlay bug where transitioning between action sheet and folder picker could leave the screen unresponsive.
- Increased the status indicator size and removed the percentage from the badge.
- Fixed an issue where frequent new photos batches would trigger sync updates for the same files repeatedly.
- Fixed system tag detection using wrong prefix, which allowed rename and delete actions on system tags.
- Added success toast confirmations to all user-facing actions: create/rename/delete folders and tags, add/remove tags, toggle favorites, and move files to folders.
- Fixed uncaught promise rejections in UploadManager.
- Hide scroll bars on folder and tag lists.
- Improved onboarding flow with better auth timeout handling, offline resilience, and polished UI.
- Restyle folder rows from cards to simple rows with hairline separators.
- Tag and directory screens now show their respective icons in the header.
- Added a back button to the SearchScreen header for easier navigation.
- Improved thumbnail scanner rendering performance by batching cache invalidation and moving hashing off the JS thread.
- The file metadata tag editor now opens the same full-screen tag modal used by the selection bar.

## 1.8.0 (2026-03-03)

### Features

- Added the ability to rename tags and folders.
- Added a stay awake toggle in sync settings to keep the screen on during long syncs.
- Added trash and soft delete with cross-device sync support.
- Files not assigned to any folder now appear under a "No folder" entry in the files view.
- Reset database migrations and remove v0 metadata compatibility.

### Fixes

- Manually importing a file that already exists now shows a warning instead of silently blocking the import.
- Fixed carousel sort order for ADDED and SIZE sorts to match the gallery.
- Search input no longer auto-capitalizes text.
- Deleting a folder now moves its files to trash instead of permanently deleting them.
- Manually imported files are no longer automatically moved to the photo import directory.
- The media view now only shows images and videos, with filter options restricted to Photos and Videos.
- Fixed onboarding failing after app reinstall due to stale Keychain credentials from a previous install.
- Settings sub-pages use the standard back arrow instead of a custom header.
- Fixed the status spinner activating on every sync heartbeat even when there's nothing to sync.
- Removed "Remove from device" option from file action sheets.
- Removed https/sia URL scheme transforms now that the SDK returns sia:// links directly.
- Renamed "directories" to "folders" throughout the app for clearer terminology.

## 1.7.0 (2026-02-23)

### Features

- Added directories for organizing files into folders.
- Added search screen with tag-based filtering.
- Added tags for organizing files with favorites support.
- Reworked the library into three tabs: Files, Tags, and Media.
- Added per-view settings so each screen remembers its own sort, filter, and view mode.
- Fixed photo sync missing photos without EXIF creation timestamps by switching to modificationTime sorting, and added periodic background re-scans to catch cross-device synced photos arriving with old timestamps.

### Fixes

- Updated archive sync settings UI to show progress date from displayDate instead of numeric cursor.

## 1.6.0 (2026-02-20)

### Features

- Added a control to delete lost file records that are no longer on the network or device.
- Added a control to export the app database for debugging.
- Added a metadata migration system for safely upgrading object metadata when the schema changes.
- Added a control to reset the sync up cursor, allowing metadata to be re-pushed for all files.
- Added sync metadata status display showing remote down and local up progress.

### Fixes

- Improved sync performance with batched database writes and adaptive polling intervals.
- Fixed app reset to fully stop background services and return to onboarding.
- Fixed thumbnails failing to generate for files with identical content hashes.
- Improved responsiveness of library updates by refining how cached data is refreshed.
- Changed log sharing to use the native share sheet instead of copying to clipboard.
- Replaced the upload icon with a spinner that shows during upload or sync activity.
- Added a syncing indicator on the empty library screen so new users can see progress.

## 1.5.1 (2026-02-14)

### Fixes

- Added error boundary and global error logging to catch and log unexpected crashes.
- Fixed a bug on Android where downloaded files would loop back to downloading.
- Fixed Android crash caused by missing Google Maps API key in CI release builds.
- Fixed copy and export logs not including all log entries.

## 1.5.0 (2026-02-13)

### Features

- Redesigned library status sheet with organized sections, count/size toggle, and aligned monospace formatting.
- Upload progress is now weighted by file size instead of equal per-file weighting.
- Structured logging with machine-readable JSONL export.

### Fixes

- Resume fetching archive photos when pending upload data drops below 4 slabs instead of waiting for 0 files.
- Fixed upload batch duration tracking to use AppState signal instead of inferring iOS suspension from gaps between adds.
- Fixed upload percentage exceeding 100% due to double-counting completed files.
- Refined log viewer with faster scopes query, limited log fetch to 500 entries, and improved new log detection.
- Switched upload stats and log scopes sheets to native page sheet modals.
- Improved upload parallelism and added proper cancellation for inflight uploads.

## 1.4.0 (2026-02-10)

### Features

- Added periodic CPU and memory usage logging for performance monitoring.
- Redesigned upload system to replace the separate scanner with direct DB polling and slab-aware batch packing.

### Fixes

- Fixed file sharing not working on Android.
- Fixed file viewer flickering and showing wrong file during sync by using a frozen ID window for carousel positions.
- Fixed crash in file details view caused by rendering a number outside a Text component.
- Fixed image reloading when switching between viewer and detail view.
- Fixed file detail view not scrollable on Android by using gesture-handler-aware ScrollView.
- Local storage stats now auto-refresh while the status sheet is open.
- Fixed orphan and eviction scanners blocking the UI by running them during startup and background tasks only, with batched processing for the orphan scanner.
- Fix file viewer flickering when library updates.
- Archive sync now waits for all files to finish uploading before continuing.
- Improved drag-to-dismiss gesture to feel more responsive with velocity-based flick detection and a lower distance threshold.
- Logs emitted before the database is ready are now queued and flushed once the logger initializes.
- Cancel uploads now actually aborts in-flight batches instead of only clearing UI state.

## 1.3.0 (2026-02-05)

### Features

- Added a floating "New logs" button with auto-follow mode to the logs screen.

### Fixes

- Fixed keychain migration to delete items before re-adding with new accessibility permissions, enabling background task access when device is locked.
- Improved packed uploader cleanup when SDK is reset.
- Removed pointless retries from SecureStore that cannot help when keychain is inaccessible.

## 1.2.0 (2026-02-04)

### Features

- Added copy to clipboard action and adaptive overflow menu to logs screen.

### Fixes

- Upgraded the SDK to fix a bug in upload packing that could corrupt objects in certain situations.
- iOS builds now use iOS 26 SDK to meet Apple's April 2026 App Store requirement.

## 1.1.0 (2026-02-03)

### Features

- E2E tests now use dedicated simulators to avoid affecting developer devices.
- Added local E2E testing infrastructure with Maestro support. Run `bun run e2e:ios` or `bun run e2e:android` to execute tests locally.
- Files are now packed into 40 MiB slabs for more efficient uploads.

### Fixes

- Improved performance for quick interactions, bulk uploads, and progress updates.
- The FileCarousel can now be dismissed with a down swipe.
- The carousel now updates automatically when files are added, removed, or renamed.
- Background tasks now wait for app initialization on iOS cold starts.
- Improved background task logging with invocation IDs and data sizes.
- Improved logging for debugging background task behavior including app state transitions, cold start detection, and keychain access diagnostics.
- Added support for selecting multiple files to download, upload, or delete at once.
- Improved performance and smoothness when swiping through files in the carousel.
- Added educational articles to menu explaining how Sia storage works.
- Fixed background uploads failing when the device is locked by using AFTER_FIRST_UNLOCK keychain accessibility.
- Fixed background tasks freezing when iOS fires timeout callback.
- Fixed an issue where deleting a file would show "failed to delete" even though the file was deleted.
- Fixed an issue where the logger was writing to the database before it was initialized.
- Added error cooldown and magic byte detection for thumbnail generation.
