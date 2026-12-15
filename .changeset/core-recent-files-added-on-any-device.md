---
core: minor
---

`files.recent` and the library's `ADDED` sort give a file another device added the time that device uploaded it, rather than the time it reached this device, and `files.recent` reports it in `addedAt`. Its new `updated` field is true when another version of the file is live or in the trash. Sync down records that upload time through the new `files.recordAddedElsewhere`.
