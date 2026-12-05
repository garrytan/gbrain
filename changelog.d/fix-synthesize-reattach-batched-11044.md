**Managed Dream synthesize now re-attaches completed child jobs with one batched indexed lookup instead of scanning the job history per transcript.**

### Fixed
- On a managed brain, Dream synthesize now looks up completed child jobs for already-synthesized transcripts with a single exact-key `idempotency_key = ANY($1::text[])` query served by `uniq_minion_jobs_idempotency`, replacing the per-transcript `OR left(idempotency_key, ...)` sequential scan that could time out on large job histories (#11044).
- Chunk key matching now requires exact unchunked keys or strict `:c<i>of<n>` suffixes so unrelated job keys sharing a `:c` prefix are never attached (#11044).
- If `gbrain jobs prune` deletes a re-attached completed child between lookup and completion checks, Dream drops that pruned child cleanly while continuing to fail the phase if a newly submitted child disappears (#11044).
