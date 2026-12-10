**Rust-backed persistence now completes queued effects and remember reads through typed storage operations.**

### Changed
- Add typed effect recovery, embedding no-op settlement, page-tier, and fence-number operations across all engine backends.
- Keep consumer registry operations as explicit Rust capability refusals until a later 5b slice adds native storage.
