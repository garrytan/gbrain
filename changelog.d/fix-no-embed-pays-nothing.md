**`gbrain sync` no longer pays for embeddings you told it not to make.**

`--no-embed` lets you import now and decide about the cost later. In two cases gbrain paid anyway.

### Fixed
- `gbrain sync --all --no-embed` on a Postgres brain queued a paid embedding job for every source. It now queues none, and prints the command that embeds each source later (#14120).
- The first sync of a source, and `gbrain sync --full`, also embedded the text every other source was still waiting with, on a brain without managed writes. A sync now embeds only the source it synced, and its estimate counts only that source.

**When you upgrade:** if a scheduled `gbrain sync --all --no-embed` was how your new pages got embedded, remove `--no-embed`. The sync then still leaves embedding to capped background jobs.

<!-- behavior-change: sync_no_embed_pays_nothing_14120 -->

Contributed by @DaCal90
