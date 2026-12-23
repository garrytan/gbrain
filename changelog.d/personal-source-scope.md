---
important: security
---
**Personal sources now follow one access rule on every read path.**

### Fixed
- Reads and room checks share the same rule for personal sources. Credentials with a source list, and calls that name nobody, read as before.
<!-- behavior-change: personal_sources_one_rule -->
