**Cleaner coding-session archives, calibrated Top-5 recall diversity, and zero-LLM per-day Session Takeaway headers.**

### Added
- Archive-lane boilerplate scrubbing (`scrubArchiveTurn`) removes harness tool placeholders, CLI OAuth banners, OpenClaw preamble, and exact XML harness wrappers after message-id calculation and secret redaction while leaving raw session readers and `gbrain transcripts ingest` untouched.
- Deterministic zero-LLM `## Session Takeaway` header on part 1 of archived coding days (repo, edited files, test commands, and error signatures, secret-redacted before truncation and neutralized against prompt injection) with no automatic database fact writes.
- Explicit `--reproject` flag on `gbrain transcripts archive run` and `gbrain transcripts archive backfill` so already-closed unchanged days stay untouched until opted in.
- Calibrated Top-5 bucket diversity cap (`applyTopBucketDiversity`) across hybrid search, keyword-only search, and keyless `recall`, capping repetitive numbered-series buckets (such as flat `pr-<N>` stubs) and same-day archive bursts to at most 2 of Top-5 when score-qualified hits from other buckets exist while leaving entity folders (`people/`, `companies/`, `meetings/`) uncapped.
