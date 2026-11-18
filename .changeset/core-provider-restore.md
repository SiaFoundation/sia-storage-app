---
core: minor
---

`app.provider.restore` takes a file that `app.provider.trash` put in the trash back out, for a file provider such as the Windows folder when the user puts a deleted file back. It takes the item id and the content version the caller holds, and restores only that version, with the file's other versions trashed with it, so the rest of a deleted folder stays in the trash. It answers the item, as it is and with nothing restored when the file still has a live version, or null when no trashed version of the file has that content version. `app.files.restoreTrashedVersion` does the restoring, by stack id and content hash, and checks for a live version in the transaction that restores, so a version restored or saved at the same moment stays current.
