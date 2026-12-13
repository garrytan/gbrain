---
important: regression
---

**Keep the HTTP server responsive during background post-sync ghost-page scans.**

### Fixed
- Background post-sync ghost-page scans now pause between pages on a 10 ms slice target and check cancellation signals inside the row loop, keeping concurrent requests and shutdown signals responsive while preserving full audits, repairs, held-page handling, and ambiguous-storage reporting.
