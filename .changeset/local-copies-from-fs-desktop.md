---
desktop: patch
platforms: macos
---

On a large library, counting and finding the files still to upload no longer holds up the background service, which during a long sync made the menu bar show it as not running. Closes https://github.com/SiaFoundation/sia-storage-app/issues/1148
