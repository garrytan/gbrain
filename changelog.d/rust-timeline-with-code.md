---
important: data-loss
---
**On the opt-in Rust engine, a timeline with code in it stays when a page is saved without it.**

### Fixed
All of these are on the opt-in Rust engine.
- A new entry that differed from an old one only in its inline code, such as `v1.1` instead of `v1.0`, counted as the old one, and the timeline could go without a notice. Now they are two entries.
- A timeline that is nothing but a code block, or has only sections without a date, stays too.

Reported by @DaCal90.
