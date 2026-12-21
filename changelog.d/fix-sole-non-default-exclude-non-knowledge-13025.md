---
bump: patch
important: data-loss
---

**Prevent sole non-default source auto-routing from hijacking unqualified writes into personal or shared skill stores and other auxiliary sources.**

### Fixed
- Excluded `personal_skills`, `shared_skills`, `storage_manifest`, connector archive sources (`google`, `github`, `meetings`, `slack`, `imessage`, `apple-contacts`, `published-works`), read-only mirrors, code-strategy repositories, guest sources, and `qm_scope` sources from tier 5.5 (`sole_non_default`) across snapshot, live, and legacy resolver paths so bare CLI commands (`put`, `sync`, `dream --phase sync`) and unqualified local stdio MCP writes (`put_page`, `remember`, `add_timeline_entry`) stay on `'default'` instead of silently misrouting into auxiliary sources (#13025, contributed by @DaCal90).
- Unified auxiliary-source classification behind `isAuxiliaryNonKnowledgeSourceConfig` across `pickSoleNonDefaultSource`, `detectNonCanonicalDuplicateCheckout`, `sourceGuardBlocksWrite` (`seed_default` guard), and `noteSuppressedSourceFlip` while preserving explicit `--source` targeting and multi-source resolution.
