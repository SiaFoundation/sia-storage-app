---
core: patch
---

`ConnectionState` has `connectionProblem`, which says what kind of failure `connectionError` describes: `unreachable`, `no-account`, `key-refused` or `no-client`. Code that builds a whole `ConnectionState` sets it, to null where it has no kind.
