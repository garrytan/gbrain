**The engine swap check no longer passes its fact-fingerprint test when no fact rows were checked.**

### Fixed
- `gbrain engine swap` and the swap plan read the shadow follower's fact fingerprint counts before they call a brain ready. Before this fix, zero mismatches over zero checked rows counted as a pass, for example when the follower stopped before it wrote its counts. Now the fingerprint test (criterion 7) reads as missing evidence unless at least one fact row was fingerprinted this epoch, so the check says NOT READY instead of READY. A missing, non-numeric or negative count is also missing evidence. A mismatch, a failed probe or a failed allocator check still fails first, as before.
