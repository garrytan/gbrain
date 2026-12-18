**Codex threads you archived are no longer invisible to transcript discovery and the conversation archive.**

### Fixed
- Archiving a thread in Codex (`codex archive`, `/archive`, or Archive in the desktop app) moves its rollout from `~/.codex/sessions/` into `~/.codex/archived_sessions/`. `gbrain transcripts status`, `gbrain transcripts ingest --all` and the conversation archive read only `sessions/`, so an archived thread was never found, and one archived before the archive's next pass never reached the brain. Both folders are now read. Threads archived long ago come in with `gbrain transcripts ingest --all` without `--since`, and with `gbrain transcripts archive backfill --from <day>`.
