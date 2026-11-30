---
kind: fix
---
With Rust shadow mode on, a shadow child that is still opening a large store is no longer killed and restarted as if it hung, and it sends heartbeats while it opens. The open now has a 4 hour limit. Past it the child exits and shadow mirroring turns itself off with store_open_timeout, with no restart, and the store is kept; read gbrain engine shadow status, child.log and faults.jsonl, fix the cause, then retry once from a fresh serving process. A call the serving process gave up on is skipped if it is still queued, and the child keeps a content-free record of its calls in calls/ under the shadow directory, which nothing deletes. When status says a brain needs a reseed, its steps are now stop, then seed --reseed --yes, which keeps the old store under retired/.
