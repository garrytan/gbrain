**Search now follows multi-hop supersession chains to surface active canonical pages while honoring temporal cutoffs, read policies, and a rollback toggle.**

<!-- behavior-change: supersession_chain_promotion_gst6937 -->
<!-- behavior-change: supersession_keyless_relaxed_title_gst6937 -->
<!-- behavior-change: supersession_rerank_ancestor_header_gst6937 -->
<!-- behavior-change: supersession_until_and_keyword_stamps_gst6937 -->

### Added
- Added bounded multi-hop supersession traversal (up to 8 hops and 64 traversed nodes across top-15 fused score plus top-5 exact keyword anchors) across Postgres, PGLite, and RustEngine via `supersedingPageEdges`, promoting active canonical replacements above superseded anchors with fork preservation (`supersession_fork`), cycle neutrality, provenance and trust checks, and the `supersede_chain_truncated` degraded stage.
- Added a single-line superseded-ancestor header (up to 160 characters) to the reranker and System One evidence gate with anchor co-retention inside a shared 35 percent rerank-pool tail budget.
- Added the `search.supersession_promote` configuration knob and bumped `KNOBS_HASH_VERSION` to segregate cached results cleanly across rollback states.

### Fixed
- Reduced keyless and vector-fallback relaxed title-arm fusion weight to 0.05x so common-word title noise no longer drowns out exact keyword matches or promoted canonical pages.
- Threaded `--until` temporal cutoffs into supersession traversal, exact-lookup identity checks, frozen-hit hydration, and keyword-mode supersession stamping so historical queries never leak post-cutoff revisions.
