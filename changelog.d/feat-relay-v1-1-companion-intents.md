### Added
- Standalone `gbrain relay` v1.1 additive companion intents in `~/.gbrain/relay/relay.sqlite` with zero owner-brain reads and zero brain database migrations. Supports video permission requests (`bobochang.youtube.video_permission.v1`) with a deterministic isolated policy evaluator, safety refusal floor for high/blocked/excessive-profanity/dangerous content, 10-minute undoable audit records, and parent custom `reply_message` propagation. Also adds sanitized detailed activity digest storage (`bobochang.activity.detailed_digest.v1` and `gbrain relay digest-list`), per-child redacted homework sync (`bobochang.homework.sync.v1` and `gbrain relay homework-push`), and photo-free karma/bedtime bonus sync (`bobochang.karma.sync.v1`).

### Fixed
- Hardened owner-only relay Unix IPC and SQLite settlement so `finalized_reconciler_record` requires an explicit matching `expected_reconciler_generation` instead of bypassing the reconciler generation fence.
- Anchored the relay reconciler push-only mtime test relative to the file timestamp so its 24-hour message TTL never expires against wall clock time.
