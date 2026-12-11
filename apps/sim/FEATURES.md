# Feature map

Every feature of the apps: what it is, where its code lives, how to reach it on
each platform, what state shows it worked, and which tests already cover it.
Read a feature's entry before changing it, and update the entry in the same diff
when the feature moves.

A `sim` block is a recipe: paste its lines to reach the place and leave it
again, from the library screen a signed-in phone opens on. `{file}`, `{folder}`
and `{tag}` stand for a file, folder and tag you have. The mobile navigation
scenario runs every recipe on iOS and Android, so a recipe that works there
works for you.

A test in `apps/sim/test` fails when a name here no longer exists: an AppService
group, a screen, a `sia` command, a table, a core service, a file, a scenario or
an integration test. It also fails when a scenario is missing from the map. It
also fails when a recipe taps a label or test id that no longer exists in the
mobile app's source.

## Features

### Files and versions

- When: adding, opening, renaming, moving, trashing, restoring and deleting
  files, and the versions kept under one name, which go to the trash a day
  after a newer version replaces them once they have uploaded.
- Code: `app.files`; screens `Library`, `Directory`, `UnavailableFiles`,
  `Trash`; desktop `TrashView`; CLI `add`, `mv`, `rm`, `ls`, `trash`
- Check: tables `files`, `objects`; `bun sim library`
- Tests: scenarios `mobile/rename-in-viewer`, `sync/edits-propagate`,
  `sync/delete-stays-deleted`, `sync/offline-conflict`,
  `sync/offline-edits-survive-kill`, `sync/same-name-on-three-devices`,
  `sync/edits-during-own-upload`, `mobile/phone-and-laptop`, `desktop/trash`;
  integration `trash-restore`, `trash-versions`, `version-sync`,
  `older-version-trash`, `full-lifecycle`, `bulk-operations`
- CLI: `bun sim sia laptop -- ls`, `bun sim sia laptop -- trash`,
  `bun sim sia laptop -- restore {file}`,
  `bun sim sia laptop -- mv {file} renamed.bin`,
  `bun sim call laptop files.renameFile <id> renamed.bin`
- Desktop: the Finder folder, `bun sim device finder mac`, then `ls`, `mv`, `rm`
  in it.
- Phone, open a file and its actions:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --contains "No folder"
bun sim device scroll-to phone --contains {file}
bun sim device tap phone --contains {file}
bun sim device tap phone --label "More actions"
bun sim device expect phone --text "Move to trash"
bun sim device tap phone --label "Close sheet"
bun sim device expect phone --text "Move to trash" --gone
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

- Phone, rename a file from its details:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --contains "No folder"
bun sim device scroll-to phone --contains {file}
bun sim device tap phone --contains {file}
bun sim device tap phone --label "Toggle file details"
bun sim device tap phone --contains "Name, "
bun sim device type phone --label "File name" "renamed-{file}"
bun sim device tap phone --text Rename
bun sim device expect phone --text "Rename File" --gone
bun sim device expect phone --contains "renamed-"
bun sim device tap phone --label "Toggle file details"
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Folders

- When: creating, renaming, deleting and restoring folders, and moving files
  into them.
- Code: `app.directories`; screens `Directory`, `Trash`; desktop `TrashView`;
  CLI `mkdir`, `mv`, `trash`
- Check: tables `directories`, `files`
- Tests: scenarios `sync/folder-rename-vs-offline-edit`,
  `sync/move-to-root-and-untag`, `sync/folder-with-versions-trashed`,
  `sync/deleted-versions-empty-a-folder`, `sync/deleted-folder-stays-deleted`,
  `desktop/finder-folder-delete-and-restore`, `mobile/folder-trash-on-phone`;
  integration `directory-cascade`, `folder-delete-versions`,
  `folder-trash-restore`
- CLI: `bun sim sia laptop -- mkdir {folder}`,
  `bun sim sia laptop -- mv {file} {folder}/`
- Phone, create a folder and open it:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --label "Create folder"
bun sim device type phone --label "Folder name" "{folder}"
bun sim device tap phone --text Create
bun sim device expect phone --label "Folder name" --gone
bun sim device expect phone --text "{folder}"
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

- Phone, move a file into a new folder:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --contains "No folder"
bun sim device scroll-to phone --contains {file}
bun sim device tap phone --contains {file}
bun sim device tap phone --label "Move to folder"
bun sim device type phone --label "Search or create folder" "{folder}"
bun sim device tap phone --contains "Create \"{folder}\""
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Tags and Favorites

- When: tagging files, the Favorites system tag, and browsing by tag.
- Code: `app.tags`; screens `TagLibrary`; CLI `tags`
- Check: tables `tags`, `file_tags`
- Tests: scenarios `sync/move-to-root-and-untag`,
  `sync/unfavorite-reaches-peer`; integration `tag-rename`, `multi-device-sync`
- CLI: `bun sim sia laptop -- tags`
- Phone, create a tag:

```sim
bun sim device tap phone --label Tags
bun sim device tap phone --label "Create tag"
bun sim device type phone --label "Tag name" "{tag}"
bun sim device tap phone --text Create
bun sim device expect phone --label "Tag name" --gone
bun sim device expect phone --contains "{tag}"
bun sim device tap phone --label Media
bun sim device expect phone --label Menu
```

- Phone, tag a file and favorite it:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --contains "No folder"
bun sim device scroll-to phone --contains {file}
bun sim device tap phone --contains {file}
bun sim device tap phone --label Favorite
bun sim device expect phone --label Unfavorite
bun sim device tap phone --label Unfavorite
bun sim device tap phone --label "Add tag"
bun sim device type phone --label "Search or create tag" "{tag}"
bun sim device tap phone --contains "Create \"{tag}\""
bun sim device tap phone --text Done
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Search

- When: finding files by name and by tag.
- Code: screens `Search`; CLI `search`
- Tests: integration `search`
- CLI: `bun sim sia laptop -- search {file}`
- Phone:

```sim
bun sim device tap phone --label Search
bun sim device type phone --label "Search files" "{file}" --submit
bun sim device expect phone --contains {file}
bun sim device tap phone --label "Close search"
bun sim device expect phone --label Menu
```

### Library views and selection

- When: sorting, filtering and switching gallery or list, and selecting many
  files to act on together.
- Code: screens `Library`, `Directory`, `TagLibrary`, `Search`
- Tests: scenarios `mobile/navigation`; integration `recent-files`
- Phone, view settings:

```sim
bun sim device tap phone --label Media
bun sim device tap phone --label "View settings"
bun sim device expect phone --text "Date Added"
bun sim device tap phone --label "Close menu"
bun sim device expect phone --text "Date Added" --gone
```

- Phone, selection mode:

```sim
bun sim device tap phone --label Media
bun sim device tap phone --label "Enter selection mode"
bun sim device expect phone --text "Select items"
bun sim device tap phone --label "Exit selection mode"
bun sim device expect phone --label Menu
```

### Uploads

- When: packing files into objects, retrying failed uploads, and what the
  Uploads list shows.
- Code: `app.uploader`, `app.uploads`; services `uploader`; screens `Uploads`
- Check: tables `objects`; `bun sim net objects`, `bun sim converge`
- Tests: scenarios `resilience/failed-adds`, `resilience/kill-mid-upload`,
  `resilience/offline-backlog`, `resilience/upload-failures-retry`,
  `mobile/failed-adds-on-phone`, `mobile/kill-mid-upload`; integration
  `upload-packing`, `upload-failed-adds`, `partial-batch-errors`,
  `sequential-batches-complete`, `files-stuck-after-batch`
- Phone, the status sheet and the Uploads list:

```sim
bun sim device tap phone --label Status
bun sim device tap phone --text Uploads
bun sim device back phone
bun sim device tap phone --text Done
bun sim device expect phone --label Menu
```

### Downloads and the local cache

- When: a file's bytes coming down to a device, download priority, how many
  downloads run at once and how much memory they hold, and freeing local
  copies.
- Code: `app.downloads`, `app.fs`, `app.cache`; setting `cacheMinAge`, the
  hold time after a file's last use; services `cacheEviction`, `transferMemoryBudget`; CLI
  `download`, `config`
- Check: `call <device> downloads.getState`; `call <device> cache.evict` runs an
  eviction pass now, and `cache.clear` removes every backed-up copy, as Clear
  Local Files does. The window starts it with `cache.startClear` and follows
  `cache.clearState`; tables `fs`
- Finder: on the desktop app a file is kept in one place once it is uploaded.
  Table `mount_copies` records what Finder holds, by the version it holds, and
  the daemon removes its cache copy of an uploaded file Finder holds whole
  (`tidyCopies`). The pass reads what the system removed from Finder
  (`syncMount`, setting `mountCursor`), counts Finder's bytes in
  `cache.bytesOnDevice`, and has Finder drop the copies unused past the hold
  time through the agent the app names in setting `mount` (`mount.dehydrate`).
  `isCloudOnly` shows Finder's copy is gone, and `finderEvict` drops one the
  way the system does on its own. Opening a file in an app moves its last use
  forward (`provider.touch`). After the indexer is changed, a file only
  Finder holds comes back into the cache to upload (`mount.resend`).
- File Explorer: on Windows the same record is kept through the provider
  process, which holds the daemon's mount link open
  (`apps/cli/src/daemon/mountLink.ts`). It sends `provider.mountChanged`
  when Windows fetches or drops a file, as the Finder extension does,
  answers the pass's `dehydrate`, and answers `list` with every file the
  folder holds, which the daemon reads as it reads Finder's list.
  `explorerState` shows a file's bytes are gone as `cloudOnly`,
  `freeUpSpace` chooses Free up space from File Explorer's menu for the file,
  and `keepOnDevice` chooses Always keep on this device.
- Folder on a CLI device: `mount()` in a scenario stands in for a file
  manager's folder, with real files in the device's `mount` directory. It
  holds the daemon's mount link open as the Windows provider does, answers
  `dehydrate` and `list`, and sends `provider.mountChanged` when it takes a
  file, as the macOS extension does.
- Tests: scenarios `mobile/clear-local-files-keeps-unuploaded`,
  `mobile/stray-copy-removed-on-resume`,
  `sync/converge-and-download`, `mobile/tapped-download-arrives`,
  `sync/small-downloads-beside-large`, `finder/cache-evicts-unused`,
  `finder/cache-keeps-unuploaded`, `finder/cache-evicts-during-opens`,
  `finder/mount-evicts-unused`,
  `desktop/cache-evicts-finder-copies`, `desktop/finder-drop-leaves-no-copy`,
  `desktop/clear-local-files`, `desktop/finder-open-counts-as-use`,
  `desktop/indexer-change-restores-from-finder`,
  `windows/one-copy-of-an-uploaded-file`,
  `windows/cache-evicts-explorer-copies`,
  `windows/free-up-space-leaves-no-copy`,
  `windows/keep-on-device-downloads`,
  `windows/daemon-restart-rereads-the-folder`; integration `downloads`, `finder-mount`,
  `fs-eviction`, `fs-adopt`, `fs-orphan`, `size-reconcile`
- Network: `net latency` adds a delay to every call and `net download-rate`
  shares one download speed between every download, the two costs that decide
  how downloads should be scheduled.
- CLI: `bun sim sia laptop -- download {file}`, and
  `bun sim sia laptop -- config set cacheMinAge 0` to make every uploaded copy
  evict on the next pass
- Desktop: `bun sim device download mac {file}` downloads a cloud-only file by
  reading it through Finder, and `bun sim device finder-state mac {file}` shows
  whether it is downloaded. Nothing in sim can evict a download: macOS answers
  that request only from the app itself.

### File types

- When: a file's stored MIME type, its name and extension on every device, and
  which types get thumbnails.
- Code: services `thumbnailScanner`; files
  `packages/core/src/lib/detectMimeType.ts`,
  `packages/core/src/lib/fileTypes.ts`
- Check:
  `bun sim sql <device> "SELECT name, type FROM files WHERE kind = 'file'"`
- Tests: scenarios `sync/file-types`, `sync/file-names-with-hash`,
  `sync/property-named-extensions`, `sync/raw-photo-types`,
  `sync/raw-photo-repair`, `sync/canon-raw-type`,
  `sync/type-change-keeps-local-copy`, `sync/unicode-names`,
  `mobile/file-types`, `mobile/raw-photo-keeps-type`, `desktop/file-types`,
  `desktop/finder-save-types`, `desktop/finder-save-unicode-names`; integration
  `thumbnail-generation`
- CLI: `bun sim seed laptop --type all` adds ten real files of every type, named
  in every shape that has broken before. `--type image`, `--type png` or
  `--type application/pdf` narrow it, and `-n` sets the count per type.

### Sync

- When: metadata pushed up, events pulled down, conflicts and convergence.
- Code: `app.sync`; services `syncUpMetadata`, `syncDownEvents`; CLI `sync`
- Check: tables `feed_meta`; `bun sim converge`, `bun sim logs`
- Tests: scenarios `resilience/kills-during-catch-up`,
  `resilience/thousand-files`, `mobile/suspend-during-sync-down`; integration
  `sync-down`, `sync-down-abort`, `sync-up-metadata`,
  `multi-device-convergence`, `feed-convergence`, `change-events`

### Imports

- When: the Files picker, the camera, shares and the photo library bringing
  files in.
- Code: `app.imports`; services `importScanner`; screens `Imports`,
  `ImportDetail`, `ImportFile`; CLI `import`
- Check: tables `imports`, `import_files`
- Tests: scenarios `mobile/mixed-import`, `mobile/kill-mid-import`,
  `mobile/import-after-resume`, `mobile/suspend-during-large-import`,
  `mobile/import-finalize-during-suspend`, `mobile/ui-add-files-sheet`,
  `photos/new-photos`, `photos/photo-library`; integration `imports`
- Phone, the Add files sheet:

```sim
bun sim device tap phone --label Media
bun sim device tap phone --label "Add files"
bun sim device expect phone --id action-import-from-files
bun sim device tap phone --label "Close sheet"
bun sim device expect phone --id action-import-from-files --gone
```

- Phone, the imports list:

```sim
bun sim device tap phone --label Status
bun sim device tap phone --text Imports
bun sim device back phone
bun sim device tap phone --text Done
bun sim device expect phone --label Menu
```

### Thumbnails

- When: the small images the library shows for photos and videos.
- Code: `app.thumbnails`; services `thumbnailScanner`
- Check:
  `bun sim sql <device> "SELECT thumbForId, thumbSize FROM files WHERE kind = 'thumb'"`
- Tests: scenarios `sync/file-types`, `sync/thumbnails-by-type`,
  `mobile/file-types`, `desktop/finder-thumbnails-for-cloud-files`;
  integration `thumbnail-generation`, `thumbnail-scanner`, `provider-thumbnails`
- Desktop: Finder draws a cloud-only file's icon from its 512px thumbnail,
  which the extension asks the daemon for with `provider.thumbnail`. A desktop
  device's `finderThumbnail()` asks Quick Look the way Finder does and says
  whether it got a `thumbnail` or an `icon`, without downloading the file.

### Finder on the Mac

- When: the desktop app's Finder folder, and the File Provider extension that
  serves it from the daemon. A save deletes the version it replaces when that
  version never left the Mac and no batch or share link holds it. A save made
  within 30 seconds of the previous save of that file waits to upload, so the
  next one can replace it.
- Code: `app.provider`, served to the extension by
  `apps/cli/src/daemon/ipc/provider.ts`
- Check: on a CLI device, stage bytes with `stage()` or `handoffTarget()`, then
  `call` its `provider.*` methods.
- Tests: scenarios `desktop/finder-opens-peer-files`,
  `desktop/finder-save-reaches-peer`,
  `desktop/finder-rename-and-delete-reach-peer`, `desktop/file-types`,
  `desktop/finder-save-types`, `desktop/finder-save-unicode-names`,
  `desktop/finder-folder-stays-online-when-the-app-reopens`,
  `desktop/finder-folder-comes-back-after-the-service-restarts`,
  `finder/concurrent-opens`, `finder/stale-base-save`,
  `finder/edit-against-remote-trash`, `finder/offline-edit-not-stranded`,
  `finder/rename-and-edit-elsewhere`, `finder/same-name-create`,
  `finder/save-survives-restart`, `finder/repeat-saves-upload-once`,
  `desktop/finder-thumbnails-for-cloud-files`; integration `provider-handoff`,
  `provider-reads`, `provider-changes`, `provider-bulk-create`,
  `provider-concurrent-opens`, `provider-write-integrity`,
  `provider-thumbnails`, `finder-replaced-saves`, `finder-repeat-saves`
- Desktop: `bun sim device finder mac` prints the folder, and `cp`, `mv`, `rm`
  and reading a file in it take the path Finder takes. `finder-state` shows what
  Finder shows for a file, `download` reads a cloud-only file through Finder,
  and `show` opens the folder in Finder. Only desktop devices run the Swift
  extension, Finder and macOS's File Provider framework.
- Online: the extension disconnects the folder, and Finder shows "Sia Storage
  isn't running" at its top, once nothing has listened on the provider socket
  for five seconds. A slow reply does not count. A desktop device's
  `folderDisconnected()` reads the state from `fileproviderctl`, which keeps it
  after the system has ended the extension, and `pauseApp()` with
  `killDaemon()` keeps the daemon down long enough to cross that line.

### File Explorer on the PC

- When: the desktop app's File Explorer folder on Windows, and the provider
  process that serves it from the daemon. What was done in the folder while
  the app or its daemon was not running, or whose callback Windows dropped,
  is found when the provider next rebuilds by comparing the folder with where
  each item was when the folder and the library last agreed, and sent in one
  batch, then the saves and new files, each with the time the volume's change
  journal recorded for it. The later of it and another device's change to the
  same file wins. Where the journal cannot say, each change counts as made
  when the app started.
- Code: `app.provider`; files
  `apps/desktop/native/windows/provider/folder.ts`,
  `apps/desktop/native/windows/provider/cloudFiles.ts`,
  `apps/desktop/native/windows/provider/agreedState.ts`, which keeps where each item
  was when the folder and the library last agreed,
  `apps/desktop/native/windows/provider/journal.ts`, which reads when each
  change was made, `apps/desktop/native/windows/provider/stateDiff.ts`, which
  compares the two, `apps/desktop/native/windows/provider/missedChanges.ts`,
  which sends what the comparison found, `packages/core/src/db/operations/providerBatch.ts`,
  `apps/desktop/native/windows/provider/teardown.ts`, which takes the folder
  down at sign-out, `apps/desktop/src/main/platform/win32.ts`
- Check: tables `files`, `mount_copies`, `fs`; `explorerState` and
  `device explorer-state win <file>` give what File Explorer draws for a
  file, its size, whether it is cloud-only, pinned or unpinned, and whether
  its placeholder is in sync, which is the tick versus the sync-pending
  arrows. The provider's log is `providerLog()`, from `provider.log` in the
  device's data directory in the VM, and `device capture` saves it with the
  daemon's and the app's logs, a copy of the app's database and an
  `explorer.json` of the folder's top level.
- Tests: scenarios `windows/explorer-opens-peer-files`,
  `windows/explorer-save-reaches-peer`,
  `windows/explorer-replacing-saves-keep-the-item`,
  `windows/explorer-swap-save-keeps-its-backup`,
  `windows/explorer-rename-and-delete-reach-peer`,
  `windows/peer-version-replaces-explorer-copy`,
  `windows/peer-rename-and-delete-reach-explorer`,
  `windows/peer-folder-rename-keeps-explorer-copies`,
  `windows/peer-changes-wait-for-an-open-file`,
  `windows/save-while-reading`, `windows/save-while-sending-keeps-the-save`,
  `windows/large-file-read-writes-it-once`,
  `windows/sign-out-waits-on-an-open-file`,
  `windows/sign-out-removes-a-large-folder`,
  `windows/signed-out-pc-has-no-folder`,
  `windows/changes-while-closed-reach-peer`,
  `windows/changes-while-closed-ordered-by-time`,
  `windows/save-by-replacing-while-closed`,
  `windows/save-by-replacing-then-rename-while-closed`,
  `windows/folder-of-thousands-removed-reaches-trash`,
  `windows/whole-folder-removed-while-closed-trashes-nothing`,
  `windows/journal-gap-sends-as-made-now`,
  `windows/save-while-closed-against-peer-save`,
  `windows/put-back-while-closed-stays`,
  `windows/folder-put-back-while-closed-stays`,
  `windows/put-back-while-running-stays`; desktop `missedChanges.test.ts`

- Windows: `bun sim up --cli laptop --windows win` runs the app in the VM with
  its folder. A scenario's `explorer*` calls are file operations made there,
  which reach the provider through Windows' Cloud Files. Only Windows devices
  run the provider's Cloud Files calls. Its decisions are unit tested on any
  platform beside `folder.ts`. `device show win` opens the folder in an
  Explorer window in the VM, and `device screenshot win shot.png` then
  captures its status icons. `pc.stop()` and `pc.start()` quit the app and
  open it again, `explorerRecycle` deletes a file or a folder to the Recycle
  Bin, `explorerPutBack` restores one from it, `clock()` reads the VM's
  clock, and `forgetJournalPosition()` has the provider's next start find no
  usable position in the change journal.

### The desktop app's windows

- When: the tray icon's status popover, the window's status view, the status
  line both share, the More menu and the sign-out dialogs.
- Code: files `apps/desktop/src/main/tray.ts`,
  `apps/desktop/src/main/windows.ts`,
  `apps/desktop/src/renderer/src/Status.tsx`,
  `apps/desktop/src/renderer/src/Details.tsx`,
  `apps/desktop/src/renderer/src/StatusLine.tsx`,
  `apps/desktop/src/renderer/src/model.ts`, `apps/desktop/src/main/menu.ts`
- Tests: scenarios `desktop/status-popover-and-window`,
  `desktop/windows-reload-after-their-page-process-dies`
- Desktop, the status popover, its More menu and the window:

```sh
bun sim device tray mac
bun sim device expect mac --text "Open Folder" --window popover
bun sim device read mac --id status-message --window popover
bun sim device tap mac --label More
bun sim device expect mac --text "Open Logs"
bun sim device open mac
bun sim device read mac --id files --window main
bun sim device ui mac
```

`device ui mac` lists both windows' elements and any open native menu or
dialog.

### The popover's activity tab

- When: the tray popover's Activity tab, listing the files added most recently
  on any device, at the time they were added there, marked "Added" or "Updated"
  and uploaded or not, Show in Finder, and the one-click share link with its
  options.
- Code: files `apps/desktop/src/renderer/src/Activity.tsx`,
  `apps/desktop/src/renderer/src/activityModel.ts`,
  `apps/desktop/src/main/reveal.ts`, `apps/desktop/src/main/finderPath.ts`;
  methods `files.recent`
- Check: tables `files`, column addedElsewhereAt; `call <device> files.recent <indexer> 10`
- Tests: scenarios `desktop/popover-activity`; integration `recent-files`
- Desktop, the tab and a link made from it:

```sh
bun sim device tray mac
bun sim device tap mac --text Activity --window popover
bun sim device read mac --id activity-file --window popover
bun sim device read mac --id activity-status --window popover
bun sim device tap mac --label "Copy a share link for report.txt" --window popover
bun sim device read mac --id activity-share --window popover
```

### Opening the Mac app at login

- When: the status window's Open at login switch, which registers the app with
  macOS as a login item. Beta and shipping builds turn it on the first time
  they have an account, and sign-out leaves it as it is.
- Code: files `apps/desktop/src/main/loginItem.ts`,
  `apps/desktop/src/renderer/src/OpenAtLogin.tsx`,
  `apps/desktop/src/renderer/src/Switch.tsx`
- State: the switch's `checked` in `device ui`, and the app's name in
  System Settings, General, Login Items.
- Tests: scenarios `desktop/open-at-login`; files
  `apps/desktop/src/main/loginItem.test.ts`
- Desktop, turning it on and off again:

```sh
bun sim device open mac
bun sim device tap mac --id open-at-login --window main
bun sim device ui mac --window main
bun sim device tap mac --id open-at-login --window main
```

A real launch at login needs a logout, which sim cannot do, so it is checked
by hand.

### Signing in on the Mac

- When: the desktop app with no account: asking the indexer for a connection,
  the recovery phrase, the tour, and setup after it. Sign-in shows only when
  the daemon says there is no account, never while it cannot be asked.
- Code: `app.auth`; files `apps/desktop/src/renderer/src/SignIn.tsx`,
  `apps/desktop/src/renderer/src/pairing.ts`,
  `apps/desktop/src/renderer/src/account.ts`,
  `apps/desktop/src/main/daemon.ts` (`accountState`),
  `apps/desktop/src/renderer/src/onboarding/Tour.tsx`,
  `apps/desktop/src/renderer/src/Setup.tsx`,
  `apps/desktop/src/renderer/src/Window.tsx`,
  `packages/mock-network/src/client/auth.ts`
- Check: `bun sim net auth` lists the connection requests, whether each was
  told it was reconnecting, and the app keys registered.
- Tests: scenarios `desktop/sign-in-new-account`,
  `desktop/sign-in-existing-account`, `desktop/sign-in-not-approved`,
  `desktop/sign-in-forgets-typed-phrase`, `desktop/tour-closed-part-way`,
  `desktop/no-sign-in-while-the-service-cannot-answer`
- Desktop, a device added signed out:

```sh
bun sim up --cli= --desktop mac --signed-out mac
bun sim net approval manual
bun sim device tap mac --text Connect
bun sim device expect mac --text "Waiting for you to approve in your browser"
bun sim net approve
bun sim device expect mac --text "Your recovery phrase"
bun sim device tap mac --label "I have written this down somewhere safe"
bun sim device tap mac --text Continue
bun sim device read mac --id tour-title
bun sim device read mac --id setup-chip-label
bun sim device tap mac --text Skip
bun sim device expect mac --text "Sia Storage is ready"
bun sim device tap mac --text Done
bun sim device read mac --id status-message
```

The tour's corner, `setup-chip-label`, names the setup step running behind it,
and reads `Ready` once setup has finished. Skip, or Finish on the last slide,
goes to the list of steps. The last slide, on the phone app, shows a code for
its App Store page as `tour-install-code`, labelled by `tour-install-label`.

A device added without `--signed-out` is signed in before the app starts, so
its sign-in window shows only after Sign Out.

### Phone lifecycle

- When: suspension, kills and switching apps on a phone.
- Code: services `suspension`
- Check: `bun sim device background`, `device kill`, `device locks` (iOS)
- Tests: scenarios `mobile/suspend-mid-upload`,
  `mobile/suspend-during-finalize`, `mobile/sign-in-during-statement`,
  `mobile/rapid-app-switching`, `mobile/import-resumes-after-suspension`;
  integration `suspension`, `app-boot`

### Keeping the phone awake

- When: the screen staying on while a keep-awake lock is held, from Stay
  awake during uploads, the first sync or a photo archive walk, and dimming
  after a minute untouched while it is.
- Code: files `apps/mobile/src/managers/autoKeepAwake.ts`,
  `apps/mobile/src/managers/screenDim.ts`,
  `apps/mobile/src/components/DimOverlay.tsx`
- Check: the overlay's test id `screen-dim` is in the tree while dimmed. Sim
  cannot read the panel's brightness, so that needs a device.
- Tests: scenarios `mobile/screen-dims-while-idle`

### Account and onboarding

- When: signing in, the recovery phrase, switching indexer and resetting.
- Code: `app.auth`; screens `OnboardingWelcome`, `OnboardingRecoveryPhrase`,
  `OnboardingAdvancedIndexer`, `SwitchIndexer`, `SwitchRecoveryPhrase`,
  `SwitchFinished`; CLI `connect`, `reset`
- Check: `bun sim net auth` lists the connection requests, whether each was
  told it was reconnecting, and the app keys registered.
- Tests: scenarios `mobile/sign-in-new-account`,
  `mobile/sign-in-existing-account`, `mobile/sign-in-waits-for-approval`,
  `mobile/resync-removes-local-copies`, which runs Clear local data and
  resync. The desktop app's are under Signing in on the Mac.
- Phone, a device added signed out:

```sh
bun sim up --cli= --ios phone --signed-out phone
bun sim net approval manual
bun sim device tap phone --id welcome-sign-in-button
bun sim device expect phone --id welcome-connecting-text
bun sim net approve
bun sim device expect phone --id recovery-title
bun sim device tap phone --id recovery-checkbox
bun sim device tap phone --id recovery-continue-button
```

A phone added without `--signed-out` is signed in by sim once the app starts,
so its onboarding screens show only after a reset.

- Phone, the Switch indexer screens:

```sim
bun sim device tap phone --label Menu
bun sim device scroll-to phone --text "Switch indexers"
bun sim device tap phone --text "Switch indexers"
bun sim device expect phone --id indexer-option-default
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Sharing

- When: share links. On the Mac, Finder's Share Link action opens the
  window's share view on the selected files, where the link is made, and
  Share links in the window's status view lists every link with Copy and
  Revoke. On the phone, Share link in a file's menu, in the selection bar
  and on the viewer's share button opens the share link sheet, and Share
  Links in the menu lists every link. On the CLI, `sia share` makes a link,
  `sia share --to`, `sia unshare` and `sia revoke` change it, and `sia links`
  lists every link with its files. A latest link opens its files on
  share.sia.storage at each file's current version, and a snapshot link at
  the versions they had when it was made, until it expires or is revoked. A
  link made on one device shows on every device of the account.
- Code: `app.shares`; files
  `packages/core/src/app/namespaces/shareLinks.ts`,
  `packages/core/src/services/shareLinks.ts`,
  `apps/cli/src/daemon/shareRequests.ts`, `apps/cli/src/commands/share.ts`,
  `apps/desktop/src/renderer/src/ShareView.tsx`,
  `apps/mobile/src/components/ShareLinkSheet.tsx`,
  `apps/mobile/src/managers/shareLinks.ts`; screens `ShareLinks`; tables
  `share_links`, `share_link_files`, `share_link_objects`
- State: `bun sim net shares` lists each live key with the files a recipient
  sees and their names as attached.
- Tests: scenarios `desktop/share-links`, `mobile/share-links`,
  `sync/share-links-from-cli`; integration `share-links`
- CLI: `bun sim sia laptop -- share {file} {file}`, then
  `bun sim sia desk -- links`
- Desktop, Finder's Share Link for two files, then the link in the window:

```sh
bun sim device finder mac
bun sim device tap mac --text "1 day" --window main
bun sim device tap mac --text "Create Link" --window main
bun sim device read mac --id share-url --window main
bun sim net shares
```

`finderShare` in a scenario sends what Finder's Share Link action sends. The
menu item itself belongs to Finder, which sim cannot click.

- Phone, the share link sheet from the viewer's share button:

```sim
bun sim device tap phone --label Files
bun sim device tap phone --contains "No folder"
bun sim device scroll-to phone --contains {file}
bun sim device tap phone --contains {file}
bun sim device tap phone --label Share
bun sim device expect phone --text "Create Link"
bun sim device tap phone --label Done
bun sim device expect phone --text "Create Link" --gone
bun sim device tap phone --label Close
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

- Phone, the list of links:

```sim
bun sim device tap phone --label Menu
bun sim device scroll-to phone --label "Share Links" --direction down
bun sim device tap phone --label "Share Links"
bun sim device expect phone --id share-links-empty
bun sim device back phone
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Settings and logs

- When: the menu's settings, the developer screen and the logs viewer.
- Code: `app.settings`, `app.logs`; screens `Menu`, `SettingsAdvanced`,
  `SettingsLogs`; CLI `config`, `logs`
- Check: tables `logs`; `bun sim logs <device>`
- Tests: integration `settings-persistence`
- Phone, the developer screen and the logs:

```sim
bun sim device tap phone --label Menu
bun sim device scroll-to phone --label Developers
bun sim device tap phone --label Developers
bun sim device scroll-to phone --label "View logs"
bun sim device tap phone --label "View logs"
bun sim device expect phone --label "Log level"
bun sim device back phone
bun sim device back phone
bun sim device tap phone --label Back
bun sim device expect phone --label Menu
```

### Slab pruning

- When: freeing network storage the library no longer uses.
- Code: services `pruneSlabs`
- Tests: integration `prune-slabs`

## Screens

How to reach and leave every phone screen and sheet, from the library.

- Library: the home screen. Tabs `Media`, `Files` and `Tags`, and header buttons
  `Menu`, `Status`, `View settings` and `Enter selection mode`.
- Directory: Files tab, a folder's name or `No folder`. Leave with `Back`.
- Tag library: Tags tab, a tag's name. Leave with `Back`.
- Search: `Search`. Leave with `Close search`.
- File viewer: a file's cell, labelled with its name. `More actions` opens its
  actions, `Toggle file details` its details, `Move to folder` and `Add tag`
  their sheets. Leave with `Close`.
- Action sheets (Add files, a file's actions): `Close sheet`, the backdrop, or a
  swipe down on one of their rows.
- Modal sheets (rename, new folder, new tag, move, tags): their header button,
  `Cancel` or `Done`.
- Status sheet: `Status`. Rows `Imports`, `Uploads`, and `Unavailable` when
  there are some. Leave with `Done`.
- Menu: `Menu`. Rows include `Import folder`, `Imports`, `Switch indexers` and
  `Developers`. Leave with `Back`.
- Developers: Menu, `Developers`. `View logs` opens the logs viewer.
- Switch indexer: Menu, `Switch indexers`. Leave with `Close`.
