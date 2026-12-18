**`gbrain doctor` no longer offers the paid embedding catch-up for chunks that wait for approval on held or capped pages.**

### Fixed
- The `embeddings` check counted chunks on pages held for embedding approval (for example an `archive_backfill` hold) or stopped at their per-page cap as its backlog, dated the backlog by them and recommended `gbrain embed --stale --catch-up`, which skips those pages: with only held chunks missing it warned with a backlog the catch-up could not select. The backlog, its age and its share now count only chunks the stale queue can embed; held chunks are reported as `held` with a pointer to `partial_embedding`, and with nothing else missing the check is `ok` with no paid action (#12286).
