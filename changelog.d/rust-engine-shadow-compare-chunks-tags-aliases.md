**Shadow mode no longer changes what a transaction writes, and chunk, tag and alias writes wait for a follow-up before they are compared.**

### Fixed
- Before this fix, a write could save argument values changed after the call while a shadow sample held the gate (releases up to v0.60.785.0, shadow on only). Only brains that run shadow mode are affected. A sampled write, and any call that waits behind it in the same transaction, now runs the arguments as they were when it was called.
- In shadow follow mode, a write in a transaction that first reads the rows it will delete now runs the arguments as they were when it was called. Before, a caller that changed its argument list while that read ran could change what the write kept, for example a tag prune that removed a tag the call named.
- In shadow mode, a statement sent on a transaction's own database handle while a shadow read holds the transaction is now sent with the values it had when it was made, as other held calls are. A value the shadow cannot copy no longer stops it from copying the other arguments of the call, and a date or map of a custom class is passed as the caller gave it, so its own formatting decides what is stored.
- In shadow follow mode, once a transaction takes a store bound to its connection, a write no longer reads the rows it will change in a savepoint. A store statement sent while that read ran could be undone with it.
- A write comparison whose saved copy of the rows before the write is missing a table is now counted as not compared, never as a match, and the swap check reads chunk, tag and alias results whenever the status carries them.
- A transaction that takes a store on its own connection (for example the writer admin store) is never sampled from then on, so the shadow cannot undo a write made through that store.
- The samples of one transaction now hold at most 4 MiB until the commit, counting their arguments and the rows they read. A sample past that is counted as not compared (`preimage_too_large`), so a large import in one transaction cannot grow shadow memory without limit.
- At most 256 sample read-backs run at once. A sample past that is counted as not compared (`readback_busy`), so a burst of writes cannot pile up read-backs in memory.

### Changed
- Chunk, tag and alias writes are not compared until the family-compare follow-up lands. Each sampled one runs untouched and is counted as not compared, with the reason `chunk_family_deferred` or `tag_alias_family_deferred`. They never counted toward the swap write bar, and the swap report's chunks and tags lines lead with the deferred count.
- `gbrain engine shadow status` prints one line with the results for each table (`content_chunks`, `tags`, `page_aliases`), and `--json` carries them as `write_comparisons.families`. Both stay empty until the follow-up turns the comparison on.
