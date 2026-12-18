**Doctor `maintenance_write_drift` now counts exactly how many drift candidates it did not check live.**

### Fixed
- Receipts older than the newest 20,000 request sequences were read with one row of lookahead past the 100 slugs checked live, and that row, already a candidate, was added once more for the overflow, while any longer tail was lost: 101 distinct candidates reported 2 unchecked, and so did 150. The read below the window now counts, before its limit, the distinct slugs that have no receipt in the window, so `unchecked` is the number of distinct candidates past the live checks: 1 and 50 (#12005).
