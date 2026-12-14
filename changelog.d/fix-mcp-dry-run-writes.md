---
important: regression
---

**Ten operations now refuse a dry run instead of saving changes.**

### Fixed
- A preview could change household records, pin or unpin questions, mute notices, store facts, register sources, stop onboarding suggestions or record a proposal decision. These operations now return `invalid_params` for `dry_run: true`. Normal writes and supported previews still work.
- Contributed by @DaCal90 in #11736 and #11738.

<!-- behavior-change: refuse_unsupported_write_previews -->
