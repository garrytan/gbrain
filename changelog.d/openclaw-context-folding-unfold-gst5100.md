**OpenClaw's gbrain-context-engine now folds older finished tool outputs into compact labelled notes with an on-demand `unfold(id)` tool instead of immediately running summary compaction.**

<!-- behavior-change: openclaw_context_folding_default_gst5100 -->

### Added
- Added deterministic context folding in `src/core/context/folding.ts` wired into `src/core/context-engine.ts` and `src/openclaw-context-engine.ts`, replacing older finished tool results outside the recent active tail window with compact notes carrying fold id, tool name, char/byte/line size, and first/last preview lines.
- Added bounded per-session folded-output storage under `~/.gbrain/context-folds/` with strict session isolation, restart persistence, owner-only permissions (0700/0600), and FIFO entry/byte/session eviction.
- Registered the direct-only `unfold(id)` tool on the OpenClaw plugin surface and declared it in `openclaw.plugin.json` so agents can expand retained outputs verbatim on demand and receive typed error codes (`invalid_fold_id`, `fold_not_found`, `fold_evicted`) for missing or evicted ids.
- Added opt-out and tuning controls via `plugins.entries.gbrain-context-engine.config.contextFolding`, file-plane `~/.gbrain/config.json` `context_folding`, and `GBRAIN_CONTEXT_FOLDING=0`, with automatic fallback to OpenClaw's runtime compactor when folding falls short or custom compaction instructions are given.
