---
core: patch
---

Files queued with `app.uploader` before the uploader is initialized wait and are queued when it starts, instead of the call throwing.
