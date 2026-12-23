---
important: data-loss
---
<!-- behavior-change: pooled_read_only_writes_saved -->
**Writes now get through on a pooled Postgres connection another program left read-only, and work whose result was not saved is no longer reported as done.**

### Fixed
- A pooler such as Supabase's shares its server connections, and a plain `SET default_transaction_read_only = on` from any other program stays on them. GBrain already worked around that for part of its writes. Now every single write the engine sends does: saving settings, links, timeline entries, page deletion, source settings, the ingest log, stored connector data and call graphs. If the database really is read-only, the write still stops with `connection_inherited_read_only`. Setting up or upgrading the schema over such a connection also still stops with that error.
- Importing a code file saves its call graph together with the page. If only the call graph can't be saved, the page and its embeddings stay, the file counts as failed, and the next sync or import writes the graph without new embedding calls. Before, the page could be saved without it, and because the file looked unchanged, later imports skipped it and its callers and callees stayed missing.
- A call to a name over 1 KB, such as a module imported from a `data:` URL, no longer costs a code file its whole call graph. Only that call is left out.
- Brain-wide maintenance starts no phase when it can't read or save its progress, because the next run would repeat that work and pay for it again. It tries a refused save three times before it gives up, and once a phase has run it keeps trying for as long as the job has time. A run that can't save that it finished ends as `partial` instead of `ok`, and a job that dies no longer makes the next one repeat the finished phases.
- Grading predictions stops after an unreadable model answer when the waiting time before the next try can't be saved after three tries. Before, the next run paid for the same answer again.
- A link that couldn't be saved while reading promises from email is logged and counted as `links_failed`. Entity extraction stops when the database refuses its links or timeline entries, instead of going on without them.

### For users of a shared Postgres pooler
- If `gbrain doctor` or your log ever showed `cannot execute INSERT in a read-only transaction`, run `gbrain reindex-code --force --no-embed` once for sources with code. It rebuilds missing call graphs and makes no embedding calls; a later embedding run may embed a few of those code chunks again.
