---
kind: fix
---
Embedding coverage, `missing_embeddings`, the brain score and the price asked before a backfill no longer count pages that an embed run leaves out: pages held for approval, at their per-page spend cap, or marked `embed_skip`. On a brain with many such pages the coverage and score go up and the quoted price goes down. `gbrain migrate embeddings` completes with such pages left. They are still searchable by keyword only until approved: `gbrain embed --held --dry-run` lists them with the cost.
