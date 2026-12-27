---
kind: fix
---
A chat call under a spend cap is sent again after a 429, a 503 or a 529, as often as without a cap and within the one reservation it already has. A free embedding model is no longer refused or stopped by a used-up backfill cap, so worker restarts cannot turn off local embedding.
