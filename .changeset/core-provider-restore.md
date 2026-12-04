---
core: minor
---

`app.provider.restore` takes a file that `app.provider.trash` put in the trash back out, for a file provider such as the Windows folder when the user puts a deleted file back. It takes the item id and the content version the caller holds, and restores only the trash entry holding that version, with what was trashed with it. It answers the item, as it is and with nothing restored when the file still has a live version, or null when no trashed version of the file has that content version.
