---
bump: patch
important: data-loss
---

**Pages renamed just before you upgrade keep their Life Chronicle events too.**

### Fixed
- An earlier release renamed a page without its Life Chronicle events, and the next nightly run removed them. If you upgrade before that run, the first one now moves the events to the page's current name and keeps them, also when you renamed the page again, renamed it back or gave its old name to another page in between (#13022, contributed by @DaCal90).
- `gbrain doctor`, `gbrain sync status` and `get_page` no longer say a page lost its Facts or Takes section when the page is fine and only took the name of a purged page. If the purged page's held result has nothing left to protect, doctor offers to clean it up.
