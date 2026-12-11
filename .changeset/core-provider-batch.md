---
core: minor
---

`app.provider.applyBatch` applies, in one transaction, where each file and folder in a storage-provider shell's folder ended up while the shell was not running, and when, and answers each file entry on its own. `app.provider.create` takes, as `saved`, the time a file's bytes were saved and the version they were edited from, adds nothing for the same bytes sent again, and answers `stale` for bytes it keeps as a past version.
