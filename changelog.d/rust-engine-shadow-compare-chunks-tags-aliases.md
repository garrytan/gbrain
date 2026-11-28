**Shadow mode now checks tag and alias writes against the Rust engine, and any difference blocks the engine swap. Chunk writes are counted as not compared for now.**

### Added
- `gbrain engine shadow` now compares five more kinds of sampled writes on a throwaway Rust store: tag writes (`addTag`, `removeTag`, `pruneFrontmatterTags`, `addPageTagsById`) and alias writes (`setPageAliases`). Before, these were only counted as "not compared".
- Chunk writes (sync and import) are not compared until the chunk-guard follow-up lands. Each sampled chunk write is counted as not compared with the reason `chunk_family_deferred`, and the status chunks line leads with that count.
- A sampled write, and any call that waits behind it in the same transaction, now runs the arguments as they were when it was called, so a caller that changes an argument afterwards cannot change what is written.
- A transaction that takes a store on its own connection (for example the writer admin store) is never sampled from then on, so the shadow can no longer undo a write made through that store.
- `gbrain engine shadow status` prints one line with the results for each table (`content_chunks`, `tags`, `page_aliases`), and `--json` carries them as `write_comparisons.families`.
- Swap readiness criterion 5 fails when any of these writes differs. A match does not count toward the 1,000 compared page and link writes the criterion asks for.
- The other alias write (`replaceDerivedAliases`) is named with a reason, never compared.
- Tag and alias samples wait in their own queue, and page and link samples always run first. A busy sync no longer pushes page and link samples out of the comparison queue.
