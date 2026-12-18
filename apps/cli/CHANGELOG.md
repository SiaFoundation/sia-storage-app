## 0.0.10 (2026-12-18)

### Fixes

- A file another device put in a folder before this device deleted, renamed or moved that folder follows the change when it syncs here, instead of bringing the folder back at its old path.

## 0.0.9 (2026-12-08)

### Fixes

- `sia daemon start` with no network keeps trying to reach the indexer and connects once it can, instead of staying disconnected until the daemon is restarted. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1128
- A `sia` command fails straight away when the background daemon exits during the request, instead of waiting 30 seconds to time out.
- `mv` on a folder no longer brings back an older version of a file in it on this or other devices.
- Commands that only read or change your library, such as `sia ls` and `sia add`, no longer wait for the background daemon to reach the indexer when they start it.
- On a large library, the background service no longer stops answering while it looks for files to upload, and `sia status` lists pending files without reading the whole library.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.

## 0.0.8 (2026-11-20)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.

### Fixes

- `sia links` lists each link's files by folder and then by name, instead of in the order they were added to the link.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.8-rc.3 (2026-11-20)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.

### Fixes

- `sia links` lists each link's files by folder and then by name, instead of in the order they were added to the link.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.8-rc.2 (2026-11-18)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.

### Fixes

- `sia links` lists each link's files by folder and then by name, instead of in the order they were added to the link.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Clearing local data, signing out and `sia reset` delete the device's copies of the library they drop. Before, those copies stayed on the device and no cleanup could find them again. `sia reset` stops without deleting anything when the daemon does not shut down. `downloads.cancelAll()` resolves once every cancelled download has settled.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.8-rc.1 (2026-11-05)

### Features

- `sia config set cacheMaxBytes` and `sia config set cacheMinAge` change how much the local cache may hold and how long a file must go unused before it can be removed, and the status window shows how much is cached against the limit.
- The files cached on this computer are kept under 4 GB by removing backed-up files that have not been used for a day, and they download again when opened.

### Fixes

- `sia links` lists each link's files by folder and then by name, instead of in the order they were added to the link.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.

## 0.0.8-rc.0 (2026-11-04)

### Features

- `sia config set cacheMaxBytes` and `sia config set cacheMinAge` change how much the local cache may hold and how long a file must go unused before it can be removed, and the status window shows how much is cached against the limit.
- The files cached on this computer are kept under 4 GB by removing backed-up files that have not been used for a day, and they download again when opened.

### Fixes

- `sia links` lists each link's files by folder and then by name, instead of in the order they were added to the link.
- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.

## 0.0.7 (2026-10-30)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- Adds `sia share`, `sia unshare`, `sia revoke` and `sia links` to make, change, revoke and list share links, the same links the phone and desktop app make.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `sia trash` lists the trash, `sia restore` puts files back with their versions, under a new name such as `notes (restored).txt` when a file has taken theirs, and `sia trash --delete` and `sia trash --empty` delete them for good.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.7-rc.5 (2026-10-29)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- Adds `sia share`, `sia unshare`, `sia revoke` and `sia links` to make, change, revoke and list share links, the same links the phone and desktop app make.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `sia trash` lists the trash, `sia restore` puts files back with their versions, under a new name such as `notes (restored).txt` when a file has taken theirs, and `sia trash --delete` and `sia trash --empty` delete them for good.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.7-rc.4 (2026-10-28)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- Adds `sia share`, `sia unshare`, `sia revoke` and `sia links` to make, change, revoke and list share links, the same links the phone and desktop app make.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `sia trash` lists the trash, `sia restore` puts files back with their versions, under a new name such as `notes (restored).txt` when a file has taken theirs, and `sia trash --delete` and `sia trash --empty` delete them for good.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.7-rc.3 (2026-10-26)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- Adds `sia share`, `sia unshare`, `sia revoke` and `sia links` to make, change, revoke and list share links, the same links the phone and desktop app make.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- Small downloads, such as the photos in a folder you open, start right away instead of waiting for large downloads to finish. Eight downloads run at once by default, up from two, including on phones that had saved the old default, and `SlotPool` can limit the total weight of what runs as well as the count.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- `sia trash` lists the trash, `sia restore` puts files back with their versions, under a new name such as `notes (restored).txt` when a file has taken theirs, and `sia trash --delete` and `sia trash --empty` delete them for good.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.
- Upload progress no longer counts files that can never upload, so it reaches complete once everything else has uploaded. `UploadCategoryStats.total` covers uploaded and remaining files only, and the new `unavailable` and `unavailableBytes` count files with no object on the indexer and no local copy, or marked lost. The phone's status sheet and `sia status` show those files separately.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.7-rc.2 (2026-10-13)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.

## 0.0.7-rc.1 (2026-10-13)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- BMP images get thumbnails, and on Linux the background service no longer tries and fails to thumbnail TIFF, HEIC and AVIF images.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.
- Files no longer upload with another file's contents when other files in the same upload could not be read.
- A file whose name contains `#` or `?` gets the type its extension names instead of a generic one.
- Opening many cloud-only files at once in Finder, or running many `sia download` commands at once, no longer fails some of them.
- Canon raw (CR3) photos are recognized from their contents, and a file Android reports with no type (`application/octet-stream`) takes its type from its name or contents instead.
- Files with an extension such as `.constructor` or `.__proto__` are stored with an unknown file type instead of a bogus one.
- A name with accents or other combined characters is stored the same way whichever app it came from, so a file saved in Finder and the same file added on a phone share one name and one version history. Names already stored are converted on the first launch after the update.
- Camera raw photos such as DNG, CR2, NEF and ARW keep their raw type on every device instead of being stored or renamed as TIFF.
- Raw photos stored as TIFF, such as DNGs an iPhone relabelled, get their raw type back the next time the app starts and catches up with the network.
- Moving a file out of a folder to the top level, or removing its last tag, now shows up on your other devices.
- When another device changes a file's type, the copy already on this device moves to match, so the file opens from disk instead of downloading again.
- Taking a file out of Favorites on one device now takes it out on your other devices too.
- A file added while the app is checking for new uploads no longer uploads twice.

## 0.0.7-rc.0 (2026-09-29)

### Fixes

- The background service frees the disk space held by older versions of a file and by trashed files once they are backed up.
- A release candidate keeps its library in `~/.sia-beta`, apart from the one a release uses, so the first candidate you run starts signed out.
- Commands that change the library, such as trashing or renaming a file, no longer fail while the library is syncing.
- `sia --version` reports the released version rather than the release candidate it was built from.
- `sia add` and `sia import` store file hashes in the same `sha256:` form as every other app, so saving identical bytes over a file added with the CLI no longer creates a duplicate version and `sia import --skip-existing` finds files added elsewhere. `FileMetadata.hash` is typed `ContentHash` from `@siastorage/core/lib/contentHash`, built with `toContentHash`, and decoded metadata and stored files with a bare hex hash gain the prefix.

## 0.0.6 (2026-08-27)

### Features

- `sia daemon start` can serve a second, narrowed socket for an OS storage-provider shell, so a desktop app can put the library in Finder without exposing the whole daemon surface to it.

### Fixes

- A second daemon can no longer start against the same data directory.

## 0.0.6-rc.0 (2026-08-25)

### Features

- `sia daemon start` can serve a second, narrowed socket for an OS storage-provider shell, so a desktop app can put the library in Finder without exposing the whole daemon surface to it.

### Fixes

- A second daemon can no longer start against the same data directory.

## 0.0.5 (2026-06-26)

### Fixes

- Periodically reclaim account storage left behind by deleted files. A background task calls the indexer's prune endpoint about once a day (and on app start/foreground, throttled).
- Moving or permanently deleting a file now affects its entire version history, not just the current version, so older versions no longer get left behind in the original folder.

## 0.0.4 (2026-05-21)

### Fixes

- Add download command for retrieving files to disk. Defaults to the current directory using the file's original name; pass `--output <path>` to choose a destination.
- Logging dispatches each entry to a registry of appenders. Available sinks: a console appender (logger pkg), a Node file appender (node-adapters), and a SQLite appender (`DbLogAppender` in core). Remote log shipping is a separate service that reads from the `logs` table — its toggle does not affect local persistence. Appenders support `pause` / `resume` for iOS suspension and a synchronous pre-suspend RAM flush.

## 0.0.3 (2026-05-13)

### Features

- The compiled CLI binary now generates image thumbnails (Bun.Image). Sharp moves to a `./thumbnail-sharp` subpath of `@siastorage/node-adapters` for Node consumers.

## 0.0.2 (2026-05-08)

### Features

- Add connect command with interactive indexer connection, browser-based approval, and recovery phrase setup.
- Add ls, mkdir, rm, mv, add, download, import, info, and reset commands.
- Add query and configuration commands with shell completion generation.
- Add CLI application with daemon-based architecture, background service scheduling, and core utility libraries.
