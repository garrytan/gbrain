---
kind: fix
---
A large staged page upload (`commit_page_upload` of a `put_page` body) now prepares under the maintenance preparation budget (120 s by default) instead of the 30 s foreground budget. On a slow host the commit no longer ends `failed` with `preparation_stalled` after two cut-off attempts.
