**Added remote thin-client mode degradation notes to affected locked GBrain skills while keeping all calibrated BM25F prefixes unchanged.**

### Added
- Documented thin-client remote transport detection (`gbrain whoami --json`), `$GBRAIN_HOME/.gbrain/` state isolation, and host-only `requires_local_engine` degradation across `webhook-transforms`, `daily-task-prep`, `brain-pdf`, `briefing`, `cold-start`, `company-brainify`, `conversation-archive`, `research-compendium`, `two-tier-extraction`, `voice-note-ingest`, and `perplexity-research`.
- Kept all 20 locked skill BM25F frontmatter and first 4,096-byte body prefixes byte-identical by placing notes strictly past byte 4,096 or in companion `hardening.md` files (including a new `skills/company-brainify/hardening.md` to keep `company-brainify/SKILL.md` under 32 KB).
