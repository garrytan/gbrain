**Add opaque `voice_ref` linkage for engineering episodes and archived transcripts without a schema migration.**

### Added
- Canonical opaque `voice_ref` identity derivation and strict validation in `src/core/voice-ref/` with zero raw audio, transcript text, URL, credential, or private ID persistence.
- Optional `voice_ref` support across `engineering-event/v1`, episode sanitization, compact/full projections, conflict reconciliation, OpenClaw adapters, and `episode_query` / `gbrain episodes query --voice-ref`.
- Correction-preserving two-way transcript linkage in owner-private `raw_data` (`voice-ref:v1`) with idempotent backfill and disjoint four-bucket zero-inference historical coverage assessment.

<!-- public-surface: no-behavior-change: additive optional voice_ref filter on episode_query only; no existing CLI or MCP contract changed -->
