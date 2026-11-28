**Shadow mode now checks chunk, tag and alias writes against the Rust engine, and any difference blocks the engine swap.**

### Added
- `gbrain engine shadow` now compares eight more kinds of sampled writes on a throwaway Rust store: chunk writes (`upsertChunks`, `sealChunks`, `deleteChunks`), tag writes (`addTag`, `removeTag`, `pruneFrontmatterTags`, `addPageTagsById`) and alias writes (`setPageAliases`). Before, these were only counted as "not compared".
- `gbrain engine shadow status` prints one line with the results for each table (`content_chunks`, `tags`, `page_aliases`), and `--json` carries them as `write_comparisons.families`.
- Swap readiness criterion 5 fails when any of these writes differs. A match does not count toward the 1,000 compared page and link writes the criterion asks for.
- The other chunk and alias writes (`deleteChunksExcept`, `moveChunkIndexes`, `sweepSegments`, `replaceDerivedAliases`) and the brain-wide embedding resets are named with a reason, never compared.
- Chunk, tag and alias samples wait in their own queue, and page and link samples always run first. A busy sync no longer pushes page and link samples out of the comparison queue.
