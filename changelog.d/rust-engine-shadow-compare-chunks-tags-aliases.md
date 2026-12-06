**The engine swap check can now compare chunk, tag and alias writes, and a difference in one fails the write check. In normal use nothing is compared yet: shadow mode starts no write sampler on a PGLite brain, and on Postgres these writes wait for the write capture to cover their tables.**

### Added
- Where a PGLite write sampler runs (today only in the test suites), the chunk writes of a sync or import (`upsertChunks`, `sealChunks`, `deleteChunks`) and the tag and alias writes (`addTag`, `removeTag`, `pruneFrontmatterTags`, `addPageTagsById`, `setPageAliases`) are replayed into a scratch Rust store, and the chunks, tags or aliases each side ends up with are compared.
- These comparisons are counted apart, by table, and never count toward the 1,000 comparable writes. The follow status shows them under `write_comparisons.families`, and the swap report's chunks, tags and aliases lines say how many were compared and how many differed.

### Changed
- Criterion 5 of the swap report fails when any chunk, tag or alias write differs between the two stores. A status that says it carries these results but cannot be read counts as no evidence.
- A chunk, tag or alias sample waits in a queue of its own, behind every waiting page or link sample, so a sync that writes many chunks cannot push page or link samples out. A sample that does not fit is counted as not compared with the reason `family_queue_full`.
- A write that the Rust store cannot copy (a chunk upsert with a seal stamp or an embedding column, `deleteChunksExcept`, `moveChunkIndexes`, `replaceDerivedAliases`) is still counted as not compared, with its reason.
- Postgres brains are unchanged for these writes: page and link writes are compared through the write capture, but chunk, tag and alias writes stay counted as not compared (`capability_missing`) until the capture covers their tables.
