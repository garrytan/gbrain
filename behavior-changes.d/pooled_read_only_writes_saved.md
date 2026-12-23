---
kind: fix
---
On Postgres behind a shared pooler, a write no longer fails when another program left the connection read-only. Brain-wide maintenance (`autopilot-global-maintenance`) now fails before starting a phase when it can't save its progress, and ends as `partial` with reason `stamp_write_failed` when it can't save that it finished; both used to end as `ok`. A code file whose call graph can't be saved is not imported and is tried again on the next sync, instead of being saved without callers and callees. If your log ever showed `cannot execute INSERT in a read-only transaction` and you index code, run `gbrain reindex --code --force --no-embed` once to rebuild missing call graphs.
