**Add an opt-in supersession and template-echo retrieval mode (off by default) and wire temporal cutoffs into search, relational recall, and think callers.**

<!-- behavior-change: supersession_chain_promotion_gst6937 -->
<!-- behavior-change: supersession_keyless_relaxed_title_gst6937 -->
<!-- behavior-change: supersession_rerank_ancestor_header_gst6937 -->
<!-- behavior-change: supersession_until_and_keyword_stamps_gst6937 -->

### Added
- Added the `search.supersession_promote` opt-in knob (default `false`, also configurable via `GBRAIN_SEARCH_SUPERSESSION_PROMOTE=1|0` with segregated `KNOBS_HASH_VERSION` cache keys) so baseline search behavior stays unchanged unless explicitly enabled.
- Added bounded multi-hop supersession traversal (up to 8 hops and 64 traversed nodes across top-15 distinct-template fused anchors plus up to 5 exact keyword anchors) across Postgres, PGLite, and RustEngine via `supersedingPageEdges`, enforcing caller ACL, privacy, trust, safe-chunk, and temporal eligibility before computing or emitting any edge, demotion, or `[ACTIVE, supersedes ...]` annotation.
- Added veto-guarded cross-page repeated-template echo collapse in `src/core/search/dedup.ts` using `claimsDivergeWithVeto` when opt-in is enabled, collapsing redundant template echoes while preserving all source citations in `collapsed` and keeping factually distinct records intact.
- Added chronology and change-history query preservation so queries asking about a change retain both the superseded predecessor and the active replacement without penalizing the predecessor.
- Added conditional single-line `[ACTIVE, supersedes ...]` markers (up to 160 characters) emitted only on pages with a true resolved `supersedes` edge, with zero tag overhead on clean control pages.

### Fixed
- Reduced keyless and vector-fallback relaxed title-arm fusion weight to 0.05x when `search.supersession_promote` is enabled so common-word title noise no longer drowns out exact keyword matches or promoted canonical pages.
- Threaded temporal cutoffs into hybrid relational recall (`buildRelationalArm`), `runThink` gather and trajectory resolution, search held-file reads (`stampHeldHits`), exact-lookup identity checks, frozen-hit hydration, and keyword-mode supersession stamping.
- Fixed `--since` combined with `--anchor` in `resolveAnchorSourceWithTemporalBounds` and `traversePathsWithTemporalBounds` so older anchor entities created before `--since` still resolve and traverse to in-window neighbors while `--until` strictly blocks future nodes.
- Excluded self-edges (`from_page_id <> to_page_id`) in `supersedingPageEdges` across PGLite, PostgreSQL, and RustEngine.
