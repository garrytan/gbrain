**Pages waiting for your approval no longer block `gbrain migrate embeddings` or a small `gbrain embed --stale` (#13346).**

<!-- behavior-change: held_pages_not_embed_work_13346 -->

### Fixed
- `gbrain migrate embeddings` completes when the only pages left are ones held for approval, such as archived conversations. It ended with "Migration incomplete" at every run. It now names those pages and prints the command that approves them (`gbrain embed --held`).
- The price asked before `gbrain embed --stale`, `embed --all` and the background embedding jobs counts only the text the run sends. It counted held pages, pages marked `embed_skip` and, with a registered search column, pieces that already had their vector, so `--max-usd` could refuse work that fit.
- Embedding coverage, the brain score, `gbrain doctor` and `gbrain advisor` no longer count held pages as missing, so they stop asking for a backfill that changes nothing. `gbrain doctor` still lists held pages under `partial_embedding`.

Nothing is embedded that wasn't before, and a held page still needs its own approval.

Reported by @DaCal90.
