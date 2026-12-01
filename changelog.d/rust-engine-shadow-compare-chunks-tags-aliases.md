**The engine swap check now compares chunk, tag and alias writes on a PGLite brain, and a difference in one fails the write check.**

### Added
- While shadow mode runs on a PGLite brain, the chunk writes of a sync or import (`upsertChunks`, `sealChunks`, `deleteChunks`) and the tag and alias writes (`addTag`, `removeTag`, `pruneFrontmatterTags`, `addPageTagsById`, `setPageAliases`) are replayed into a scratch Rust store, and the chunks, tags or aliases each side ends up with are compared.
- These comparisons are counted apart, by table, and never count toward the 1,000 comparable writes. The follow status shows them under `write_comparisons.families`, and the swap report's chunks, tags and aliases lines say how many were compared and how many differed.

### Changed
- Criterion 5 of the swap report fails when any chunk, tag or alias write differs between the two stores. A status that says it carries these results but cannot be read counts as no evidence.
- A chunk, tag or alias sample waits in a queue of its own, behind every waiting page or link sample, so a sync that writes many chunks cannot push page or link samples out. A sample that does not fit is counted as not compared with the reason `family_queue_full`.
- A write that the Rust store cannot copy (a chunk upsert with a seal stamp or an embedding column, `deleteChunksExcept`, `moveChunkIndexes`, `replaceDerivedAliases`) is still counted as not compared, with its reason.
- Postgres brains are unchanged: their writes are still not sampled, and these writes stay counted as not compared until capture covers those tables.
