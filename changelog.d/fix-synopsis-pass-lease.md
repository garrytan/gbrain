**A concurrent synopsis pass on the same page now waits for the whole first pass instead of taking over its remaining segments and racing the page stamp.**

### Fixed
- Re-embedding a segmented page with synopsis now holds the page embedding lease for the full pass. A second job that arrives while the first is running waits until the first settles the page, then finds all segments settled and pays for nothing, so the first returns its page-fallback result instead of a transient page-changed retry.

<!-- behavior-change: synopsis_pass_lease_14456 -->
