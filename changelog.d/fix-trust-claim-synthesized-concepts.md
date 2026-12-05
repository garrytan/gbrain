<!-- behavior-change: synthesize_concepts_trust_cap_11067 -->
**Legacy `synthesize_concepts` pages stay capped at `agent_written` during `gbrain trust claim-sources` and backfill.**

### Fixed
- Cap pages whose frontmatter `synthesized_by` starts with `synthesize_concepts` (and their child facts, takes, and timeline entries) at `agent_written` in `frontmatterTrustCaps`, `frontmatterTrustCapsSql`, and `gbrain trust backfill` so `gbrain trust claim-sources` never lifts pre-`#7914` model-written concept pages to `operator_curated`.
- Surface already-lifted legacy `synthesize_concepts` pages through `gbrain trust claim-sources --relower` and `gbrain doctor` `trust_sources_unclaimed`.
