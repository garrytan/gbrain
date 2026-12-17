**The conversation archive now supports `transcripts.archive.max_bytes` and `--max-bytes` for large Hermes SQLite stores, takes one snapshot per run, and enforces disk-space and JSONL memory guards.**

### Added
- Add validated `transcripts.archive.max_bytes` config key and `--max-bytes N` CLI override on `gbrain transcripts archive run` and `backfill` so Hermes stores over the 512 MiB default archive cleanly in both manual and unattended maintenance passes (#10853).
- Enforce a 16 GiB hard upper ceiling on `transcripts.archive.max_bytes` and `--max-bytes` across archive and ingest commands, and verify available free space in `TMPDIR` before creating a Hermes SQLite snapshot (#10853).

### Fixed
- Reuse a single transactional Hermes SQLite snapshot per archive run with targeted per-session lookups and guaranteed `finally` cleanup instead of re-running `VACUUM INTO` once per session (#10853).
- Keep single-file JSONL harnesses strictly capped at 50 MiB when `transcripts.archive.max_bytes` or `archive --max-bytes` is raised for Hermes SQLite stores (#10853).
