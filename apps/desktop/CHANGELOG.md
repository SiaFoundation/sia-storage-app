## 0.0.3-rc.3 (2026-12-23)

### Fixes

- When the app opens before your computer has a network, such as right after a restart, it signs in as soon as the network comes up instead of staying on "Connecting to indexer" until you restart it.
- Activity lists files added on your other devices at the time they were added there, instead of all at the moment they reached this computer, and an edited file shows when it was updated.
- Saving a file in the Finder folder while Sia Storage is offline or still signing in no longer shows an error, and the file uploads once it is signed in.
- Signing out no longer leaves an empty Sia Storage folder in Finder. The folder appears once you sign in.
- The status now says when the indexer can't be reached and Sia Storage is still trying, when the indexer refuses this computer's sign-in and what to check, and when it isn't signed in, and signing in while offline finishes and waits for the network instead of saying connecting failed.
- On Windows with display scaling such as 125%, the status popover from the notification area keeps its size instead of growing past the edge of the screen, and the app's window opens inside the screen.
- Sia Storage now installs on Windows for your account, without asking for an administrator, shows your library as a folder in File Explorer, and keeps itself up to date. The installer and the app are signed by the Sia Foundation.
- The sia.storage logo keeps its colours in the light theme.
- A file saved again and again in the Finder folder while offline or behind on uploads uploads only its newest save, instead of every save in turn. A save that a share link names, or that has started uploading, still uploads.
- When Sia Storage's background service stops unexpectedly and starts again, the Finder folder comes back on its own instead of saying "Sia Storage isn't running" until you reopen the app.
- A file another device put in a folder before you deleted, renamed or moved that folder on this computer follows the change when it arrives, instead of bringing the folder back at its old name.
- Renaming or moving a folder in Finder no longer brings back an older version of a file in it on this Mac or your other devices.
- A file saved again within 30 seconds in the Finder folder waits to upload until the saves stop for 30 seconds, or for at most 2 minutes, so an app that saves every few seconds uploads a few versions instead of hundreds. A file's first save, a save after a longer pause and a newly added file upload at once as before, and sharing a waiting file uploads it at once.
- On a large library, counting and finding the files still to upload no longer holds up the background service, which during a long sync made the menu bar show it as not running. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1148
- While sign-in waits for approval, you can copy the approval link or open it again, and an approval that does not arrive says to choose Connect again instead of saying the connection was refused.
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 0.0.3-rc.2 (2026-12-11)

### Fixes

- When the app opens before your computer has a network, such as right after a restart, it signs in as soon as the network comes up instead of staying on "Connecting to indexer" until you restart it.
- Saving a file in the Finder folder while Sia Storage is offline or still signing in no longer shows an error, and the file uploads once it is signed in.
- The status now says when the indexer can't be reached and Sia Storage is still trying, when the indexer refuses this computer's sign-in and what to check, and when it isn't signed in, and signing in while offline finishes and waits for the network instead of saying connecting failed.
- Sia Storage now installs on Windows for your account, without asking for an administrator, shows your library as a folder in File Explorer, and keeps itself up to date.
- The Windows installer and app are signed by the Sia Foundation.
- The sia.storage logo keeps its colours in the light theme.
- A file saved again and again in the Finder folder while offline or behind on uploads uploads only its newest save, instead of every save in turn. A save that a share link names, or that has started uploading, still uploads.
- When Sia Storage's background service stops unexpectedly and starts again, the Finder folder comes back on its own instead of saying "Sia Storage isn't running" until you reopen the app.
- Renaming or moving a folder in Finder no longer brings back an older version of a file in it on this Mac or your other devices.
- A file saved again within 30 seconds in the Finder folder waits to upload until the saves stop for 30 seconds, or for at most 2 minutes, so an app that saves every few seconds uploads a few versions instead of hundreds. A file's first save, a save after a longer pause and a newly added file upload at once as before, and sharing a waiting file uploads it at once.
- On a large library, counting and finding the files still to upload no longer holds up the background service, which during a long sync made the menu bar show it as not running. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1148
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 0.0.3-rc.1 (2026-12-11)

### Fixes

- When the app opens before your computer has a network, such as right after a restart, it signs in as soon as the network comes up instead of staying on "Connecting to indexer" until you restart it.
- Saving a file in the Finder folder while Sia Storage is offline or still signing in no longer shows an error, and the file uploads once it is signed in.
- The status now says when the indexer can't be reached and Sia Storage is still trying, when the indexer refuses this computer's sign-in and what to check, and when it isn't signed in, and signing in while offline finishes and waits for the network instead of saying connecting failed.
- Sia Storage now installs on Windows for your account, without asking for an administrator, shows your library as a folder in File Explorer, and keeps itself up to date.
- The Windows installer and app are signed by the Sia Foundation.
- A file saved again and again in the Finder folder while offline or behind on uploads uploads only its newest save, instead of every save in turn. A save that a share link names, or that has started uploading, still uploads.
- When Sia Storage's background service stops unexpectedly and starts again, the Finder folder comes back on its own instead of saying "Sia Storage isn't running" until you reopen the app.
- Renaming or moving a folder in Finder no longer brings back an older version of a file in it on this Mac or your other devices.
- A file saved again within 30 seconds in the Finder folder waits to upload until the saves stop for 30 seconds, or for at most 2 minutes, so an app that saves every few seconds uploads a few versions instead of hundreds. A file's first save, a save after a longer pause and a newly added file upload at once as before, and sharing a waiting file uploads it at once.
- On a large library, counting and finding the files still to upload no longer holds up the background service, which during a long sync made the menu bar show it as not running. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1148
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 0.0.3-rc.0 (2026-12-10)

### Fixes

- When the app opens before your computer has a network, such as right after a restart, it signs in as soon as the network comes up instead of staying on "Connecting to indexer" until you restart it.
- Saving a file in the Finder folder while Sia Storage is offline or still signing in no longer shows an error, and the file uploads once it is signed in.
- The status now says when the indexer can't be reached and Sia Storage is still trying, when the indexer refuses this computer's sign-in and what to check, and when it isn't signed in, and signing in while offline finishes and waits for the network instead of saying connecting failed.
- Sia Storage now installs on Windows for your account, without asking for an administrator, shows your library as a folder in File Explorer, and keeps itself up to date.
- A file saved again and again in the Finder folder while offline or behind on uploads uploads only its newest save, instead of every save in turn. A save that a share link names, or that has started uploading, still uploads.
- When Sia Storage's background service stops unexpectedly and starts again, the Finder folder comes back on its own instead of saying "Sia Storage isn't running" until you reopen the app.
- Renaming or moving a folder in Finder no longer brings back an older version of a file in it on this Mac or your other devices.
- A file saved again within 30 seconds in the Finder folder waits to upload until the saves stop for 30 seconds, or for at most 2 minutes, so an app that saves every few seconds uploads a few versions instead of hundreds. A file's first save, a save after a longer pause and a newly added file upload at once as before, and sharing a waiting file uploads it at once.
- On a large library, counting and finding the files still to upload no longer holds up the background service, which during a long sync made the menu bar show it as not running. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1148
- A snapshot link made before a file finished uploading shows the version that was shared, even when the file was saved again before that version uploaded.
- Older versions of a file move to the Trash a day after a newer version replaces them on the device, once both have uploaded, and are deleted for good 30 days later like anything else in the Trash. A version restored from the Trash comes back as the current version.
- A version saved on this device that a newer version replaced before it uploaded now uploads and joins the file's version history on every device, and the status counts it as waiting to upload, or as failed while it cannot be read.

## 0.0.2 (2026-11-20)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.
- The status window has Clear Local Files, which removes this Mac's copies of files that are already backed up and keeps the rest.
- Downloads in the Finder folder are removed once they have gone an hour unused, as the app's own copies are, and Clear Local Files removes them too. A removed file stays in the folder and downloads again when opened. Clear Local Files runs in the background, and the window shows it running until it finishes. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1063.
- Sia Storage opens when you log in, so the Finder folder and syncing are back after a restart without opening the app. It is turned on the first time the app has an account, and the Open at login switch in the status window turns it off.
- The menu bar popover has an Activity tab listing the files added most recently, each with its thumbnail or file type icon and whether it is uploaded yet. Clicking a file shows it in Finder, and a button beside it copies a share link in one click, using link settings you can change next to the button.
- Finder shows each photo and video's own thumbnail in the Sia Storage folder, including files that are not downloaded to the Mac.

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file you open or save in the Finder folder is kept once on your Mac instead of twice, so when you choose Remove Download in Finder, or macOS removes a download to free space, the space comes back at once.
- Files you open from the Finder folder count as recently used, so when the cache needs room it removes files you have not opened first.
- The Finder folder appears when macOS drops the app's first attempt to add it at launch, instead of staying missing until the app is relaunched.
- Finder shows which files are still uploading.
- The app's window is dark in dark mode and white in light mode, like other Mac windows, instead of a washed-out gray that made everything in it harder to read.
- The On this Mac total counts files that only the Finder folder holds, such as a video you watched part of.
- A file that another device replaces while Finder is reading it in parts, such as a video that is playing, is no longer left with bytes from both versions.
- Restart installs a downloaded update and reopens the app, instead of sometimes doing nothing. If the install fails, the app says so and Restart can be tried again.
- The app no longer asks you to sign in again when its background service is still starting or busy, such as right after an update, and a window opened before the service answers shows your library once it does.
- The status line in the menu bar popover and the window shows one progress ring in place of a spinner and a bar, filling as files upload and spinning while there is no measure, and setup's steps show the same ring.
- The background sync process shows as "Sia Storage Sync" in Activity Monitor instead of "bun".
- An update waiting for a restart no longer goes stale: the app keeps checking for releases and downloads a newer one in the background, so one restart installs the newest version.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.2-rc.3 (2026-11-20)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.
- The status window has Clear Local Files, which removes this Mac's copies of files that are already backed up and keeps the rest.
- Downloads in the Finder folder are removed once they have gone an hour unused, as the app's own copies are, and Clear Local Files removes them too. A removed file stays in the folder and downloads again when opened. Clear Local Files runs in the background, and the window shows it running until it finishes. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1063.
- Sia Storage opens when you log in, so the Finder folder and syncing are back after a restart without opening the app. It is turned on the first time the app has an account, and the Open at login switch in the status window turns it off.
- The menu bar popover has an Activity tab listing the files added most recently, each with its thumbnail or file type icon and whether it is uploaded yet. Clicking a file shows it in Finder, and a button beside it copies a share link in one click, using link settings you can change next to the button.
- Finder shows each photo and video's own thumbnail in the Sia Storage folder, including files that are not downloaded to the Mac.

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file you open or save in the Finder folder is kept once on your Mac instead of twice, so when you choose Remove Download in Finder, or macOS removes a download to free space, the space comes back at once.
- Files you open from the Finder folder count as recently used, so when the cache needs room it removes files you have not opened first.
- The Finder folder appears when macOS drops the app's first attempt to add it at launch, instead of staying missing until the app is relaunched.
- Finder shows which files are still uploading.
- The app's window is dark in dark mode and white in light mode, like other Mac windows, instead of a washed-out gray that made everything in it harder to read.
- The On this Mac total counts files that only the Finder folder holds, such as a video you watched part of.
- A file that another device replaces while Finder is reading it in parts, such as a video that is playing, is no longer left with bytes from both versions.
- Restart installs a downloaded update and reopens the app, instead of sometimes doing nothing. If the install fails, the app says so and Restart can be tried again.
- The app no longer asks you to sign in again when its background service is still starting or busy, such as right after an update, and a window opened before the service answers shows your library once it does.
- The status line in the menu bar popover and the window shows one progress ring in place of a spinner and a bar, filling as files upload and spinning while there is no measure, and setup's steps show the same ring.
- The background sync process shows as "Sia Storage Sync" in Activity Monitor instead of "bun".
- An update waiting for a restart no longer goes stale: the app keeps checking for releases and downloads a newer one in the background, so one restart installs the newest version.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.2-rc.2 (2026-11-18)

### Features

- `sia config set cacheMinAge` changes how long a file must go unused before its local copy is removed, and the status window shows how much is cached, with how much of it hasn't uploaded yet and so stays until it does.
- Backed-up files cached on this computer are removed once they have gone an hour unused, and they download again when opened.
- The status window has Clear Local Files, which removes this Mac's copies of files that are already backed up and keeps the rest.
- Downloads in the Finder folder are removed once they have gone an hour unused, as the app's own copies are, and Clear Local Files removes them too. A removed file stays in the folder and downloads again when opened. Clear Local Files runs in the background, and the window shows it running until it finishes. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1063.
- Sia Storage opens when you log in, so the Finder folder and syncing are back after a restart without opening the app. It is turned on the first time the app has an account, and the Open at login switch in the status window turns it off.
- The menu bar popover has an Activity tab listing the files added most recently and whether each is uploaded yet, with buttons to show a file in Finder or copy a share link to it in one click, using link settings you can change beside the button.
- Finder shows each photo and video's own thumbnail in the Sia Storage folder, including files that are not downloaded to the Mac.

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- A file you open or save in the Finder folder is kept once on your Mac instead of twice, so when you choose Remove Download in Finder, or macOS removes a download to free space, the space comes back at once.
- Files you open from the Finder folder count as recently used, so when the cache needs room it removes files you have not opened first.
- The Finder folder appears when macOS drops the app's first attempt to add it at launch, instead of staying missing until the app is relaunched.
- Finder shows which files are still uploading.
- The app's window is dark in dark mode and white in light mode, like other Mac windows, instead of a washed-out gray that made everything in it harder to read.
- The On this Mac total counts files that only the Finder folder holds, such as a video you watched part of.
- A file that another device replaces while Finder is reading it in parts, such as a video that is playing, is no longer left with bytes from both versions.
- Restart installs a downloaded update and reopens the app, instead of sometimes doing nothing. If the install fails, the app says so and Restart can be tried again.
- The app no longer asks you to sign in again when its background service is still starting or busy, such as right after an update, and a window opened before the service answers shows your library once it does.
- The background sync process shows as "Sia Storage Sync" in Activity Monitor instead of "bun".
- An update waiting for a restart no longer goes stale: the app keeps checking for releases and downloads a newer one in the background, so one restart installs the newest version.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.
- The status says "Waiting to upload" while files on the device have not uploaded yet, instead of "Up to date" on desktop and "Importing" on mobile. `@siastorage/core/lib/uploadActivity` adds `summarizeUploads` and `filesWaitingToUpload` for building that status.
- The status says when the account's storage is full and how many files are waiting on it, and how many files could not upload while they wait to be tried again. A file saved while the account is full waits for room instead of failing. `app.uploads.getState()` reports `storageFull`, and `files.query` takes `ids` to limit a query to those rows.
- A file trashed before it finishes uploading leaves the upload queue and is not uploaded, and neither are its thumbnails. A restored file waits to upload like any other new file.
- A file that fails to upload is tried again after a delay that grows with each failure, instead of over and over without a pause. A file that can't be read waits up to 30 minutes, a network failure up to 2 minutes, and every file is tried again as soon as the connection comes back.

## 0.0.2-rc.1 (2026-11-05)

### Features

- `sia config set cacheMaxBytes` and `sia config set cacheMinAge` change how much the local cache may hold and how long a file must go unused before it can be removed, and the status window shows how much is cached against the limit.
- The files cached on this computer are kept under 4 GB by removing backed-up files that have not been used for a day, and they download again when opened.
- The status window has Clear Local Files, which removes this Mac's copies of files that are already backed up and keeps the rest.
- Sia Storage opens when you log in, so the Finder folder and syncing are back after a restart without opening the app. It is turned on the first time the app has an account, and the Open at login switch in the status window turns it off.
- The menu bar popover has an Activity tab listing the files added most recently and whether each is uploaded yet, with buttons to show a file in Finder or copy a share link to it in one click, using link settings you can change beside the button.
- Finder shows each photo and video's own thumbnail in the Sia Storage folder, including files that are not downloaded to the Mac.

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- The app's window is dark in dark mode and white in light mode, like other Mac windows, instead of a washed-out gray that made everything in it harder to read.
- Restart installs a downloaded update and reopens the app, instead of sometimes doing nothing. If the install fails, the app says so and Restart can be tried again.
- The app no longer asks you to sign in again when its background service is still starting or busy, such as right after an update, and a window opened before the service answers shows your library once it does.
- The background sync process shows as "Sia Storage Sync" in Activity Monitor instead of "bun".
- An update waiting for a restart no longer goes stale: the app keeps checking for releases and downloads a newer one in the background, so one restart installs the newest version.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.

## 0.0.2-rc.0 (2026-11-04)

### Features

- `sia config set cacheMaxBytes` and `sia config set cacheMinAge` change how much the local cache may hold and how long a file must go unused before it can be removed, and the status window shows how much is cached against the limit.
- The files cached on this computer are kept under 4 GB by removing backed-up files that have not been used for a day, and they download again when opened.
- The status window has Clear Local Files, which removes this Mac's copies of files that are already backed up and keeps the rest.
- The menu bar popover has an Activity tab listing the files added most recently and whether each is uploaded yet, with buttons to show a file in Finder or copy a share link to it in one click, using link settings you can change beside the button.
- Finder shows each photo and video's own thumbnail in the Sia Storage folder, including files that are not downloaded to the Mac.

### Fixes

- A deleted folder no longer stays behind empty or comes back on your other devices. It goes to the trash as one item, and restoring it, or a file trashed from it earlier, puts the files back in the folders they came from, creating them again if needed. Trashing the last file in a folder removes the folder too, except in the Finder folder on the Mac, which keeps it until you delete it.
- The app's window is dark in dark mode and white in light mode, like other Mac windows, instead of a washed-out gray that made everything in it harder to read.
- Restart installs a downloaded update and reopens the app, instead of sometimes doing nothing. If the install fails, the app says so and Restart can be tried again.
- A file's local copy is no longer removed to save space, and Finder no longer treats it as backed up, until the file is on the indexer you use now, so switching indexers cannot leave a file with no copy the new indexer can get.
- Opening a file from Finder no longer fails when the cache removes its copy at the same moment, and a download is never cut short by cache cleanup. `fs.removeFile` takes `skipIfLocked` and resolves whether it removed the file.
- Share Link lists the files being shared, and the files on a link once it is made, by folder and then by name, in the same order on every device.
- Putting a file in the trash, on its own or by deleting its folder, takes it off your share links, and restoring it no longer shares it again.

## 0.0.1 (2026-10-30)

### Features

- The app checks for new versions, downloads them in the background and offers to restart to install. Beta installs update to every new beta and stable release.
- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.
- Opening the disk image shows the app beside your Applications folder, with an arrow between them and a line that says to drag it there.
- Opening the app after an update replaces a background service the previous version left running, so the app no longer works against the old version's code until the Mac restarts. A background service started from the command line, or one left by a version from before this release, is restarted only if you agree.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- The window has a Trash view, opened from the status view, that lists deleted files with how long until they are deleted for good, and puts them back or deletes them now.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.1-rc.6 (2026-10-29)

### Features

- The app checks for new versions, downloads them in the background and offers to restart to install. Beta installs update to every new beta and stable release.
- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.
- Opening the disk image shows the app beside your Applications folder, with an arrow between them and a line that says to drag it there.
- Opening the app after an update replaces a background service the previous version left running, so the app no longer works against the old version's code until the Mac restarts. A background service started from the command line, or one left by a version from before this release, is restarted only if you agree.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- The window has a Trash view, opened from the status view, that lists deleted files with how long until they are deleted for good, and puts them back or deletes them now.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.1-rc.5 (2026-10-28)

### Features

- The app checks for new versions, downloads them in the background and offers to restart to install. Beta installs update to every new beta and stable release.
- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.
- Opening the disk image shows the app beside your Applications folder, with an arrow between them and a line that says to drag it there.
- Opening the app after an update replaces a background service the previous version left running, so the app no longer works against the old version's code until the Mac restarts. A background service started from the command line, or one left by a version from before this release, is restarted only if you agree.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- The window has a Trash view, opened from the status view, that lists deleted files with how long until they are deleted for good, and puts them back or deletes them now.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.1-rc.4 (2026-10-26)

### Features

- The app checks for new versions, downloads them in the background and offers to restart to install. Beta installs update to every new beta and stable release.
- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.
- Opening the app after an update replaces a background service the previous version left running, so the app no longer works against the old version's code until the Mac restarts. A background service started from the command line, or one left by a version from before this release, is restarted only if you agree.
- Uploads and downloads share a memory budget sized from what the device can spare, instead of each taking a tenth of its total memory, and downloads keep part of it however large an upload is. `AppServiceAdapters.readMemory` supplies the reading.
- The window has a Trash view, opened from the status view, that lists deleted files with how long until they are deleted for good, and puts them back or deletes them now.
- Portrait iPhone photos and other rotated HEIC and TIFF images get upright previews when added from the desktop app or the CLI, instead of previews turned on their side.

## 0.0.1-rc.3 (2026-10-13)

### Features

- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.

## 0.0.1-rc.2 (2026-10-13)

### Features

- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
- After signing in, a short tour shows how Sia Storage keeps your files private and where to find them, with setup progress in its corner and a code to scan for the phone app, followed by a list of the setup steps as they finish.
- The window lists your share links under Share links, where each can be copied or revoked.
- Signing in asks for approval in your browser first, then shows a new recovery phrase for a new account or asks for the phrase an existing account already has.
- Opening the app shows your library, uploads and sync in a window, and the menu bar popover and the window share one status line that names what is happening.
- Share files from Finder with Share Link…, which makes a link anyone can open at share.sia.storage that shows either each file's latest version or the files as they are now.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.

## 0.0.1-rc.1 (2026-09-29)

### Features

- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.

### Fixes

- The app has the Sia Storage icon in Finder, Launchpad and System Settings.

## 0.0.1-rc.0 (2026-09-21)

### Features

- A macOS menu bar app that puts your Sia files in Finder. Browse and open them like any other folder, add and edit files, and see storage, sync and upload progress from the menu bar.
