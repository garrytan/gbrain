---
kind: default
---
On a brain without managed writes, an `ingest_capture` job whose note was refused (unreadable frontmatter, a tag or a page over its limit) now ends `dead` with the code, reason and line, instead of `completed` with `status: error` or `skipped` and no reason. A script that waits for `completed` has to handle `dead`. Notes lost before this version are not stored by the upgrade: their text is still in the job until `gbrain jobs prune` removes it. Find them with `gbrain jobs list --status completed` and `gbrain jobs get <id>` (result `status: error`), correct the note, and send it again (#13500).
