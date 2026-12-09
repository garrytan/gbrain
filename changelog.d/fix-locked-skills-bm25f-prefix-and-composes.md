**Restored calibrated routing prefixes on 20 bundled skills while keeping all eval-loop safety hardening, and added composable skill authoring guidance to `skill-creator`.**

### Fixed
- Restored the calibrated `v0.60.781.0` YAML frontmatter and first-4 KB BM25F body prefix byte-for-byte on all 20 bundled skills modified in `#11257` (`academic-verify`, `article-enrichment`, `ask-user`, `blog-ingest`, `brain-pdf`, `briefing`, `bulk-ingestion`, `citation-graph-ingest`, `cold-start`, `company-brainify`, `conversation-archive`, `daily-task-manager`, `daily-task-prep`, `fact-check`, `meeting-ingestion`, `perplexity-research`, `research-compendium`, `two-tier-extraction`, `voice-note-ingest`, and `webhook-transforms`), preserving all `#11257` hardening strictly past byte 4,096 or in companion `hardening.md` files and aligning `skills/RESOLVER.md` and `routing-eval.jsonl` fixtures with the restored triggers.
- Added `test/locked-skills-bm25f-prefix.test.ts` to pin the calibrated frontmatter and first-4 KB `boundBody` SHA-256 hashes across all 20 locked skills and `skill-creator`.

### Changed
- Appended the composable skills `composes` factoring guidance to the tail of `skills/skill-creator/SKILL.md` past byte 4,096 so its calibrated routing prefix stays byte-identical.
- Removed the stale `cold-start` row from `skills/skill-budgets.tsv` now that its `SKILL.md` sits below the 16,384-byte default cap, and regenerated bundled skills, lock files, plugin trees, and `llms-full.txt`.
