**Rust-backed persistence now completes queued effects and remember reads through typed storage operations.**

### Changed
- Add typed effect recovery, embedding no-op settlement, consumer heartbeat, page-tier, and fence-number operations across all engine backends.
