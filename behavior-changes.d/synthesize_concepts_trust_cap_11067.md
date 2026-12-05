---
kind: fix
---
Legacy concept pages stamped with synthesized_by starting with synthesize_concepts (written before trust_tier markers were added to derived concepts) are now capped at agent_written when gbrain trust claim-sources lifts a source or gbrain trust backfill runs, so they no longer read as your own notes. Rows an earlier claim already lifted change only when you run gbrain trust claim-sources --relower (preview with gbrain trust claim-sources --relower --dry-run first, and add --source <id> for a source whose claim has ended), and gbrain doctor counts them.
