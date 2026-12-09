### Added
- Native Gemini CLI transcript adapter and discovery root under `~/.gemini/tmp` (`GEMINI_CONFIG_DIR` and `GEMINI_CLI_HOME` honored), supporting streaming JSONL with `$set`/`$patch`/`$rewindTo`, legacy single-JSON sessions, depth-1 subagent chats, strict symlink confinement, and graceful skipping on malformed files (GST-5928).
- Opt-in live-session archive embedding via `gbrain transcripts archive run --embed` and `--quiet-minutes N` (including `0` in `transcripts.archive.quiet_minutes`) to release same-day `archive_open_day` holds and embed newly archived pages while keeping default runs keyword-only and backfill cost approval intact (GST-5928).

### Fixed
- CJK keyword search on large Postgres brains now runs candidate-first ID narrowing with longest-term-first `AND` ordering and deferred primary-key TF scoring, reuses cached candidate IDs without rescanning `content_chunks` when full scoring times out, preserves strict matches if OR fallback times out, jumps straight to OR salvage on strict timeouts, gives single-term queries the full scan budget, and removes `pg_class.reltuples` reads on PGLite (#10613, reported by @HirotakeMachiyama).
