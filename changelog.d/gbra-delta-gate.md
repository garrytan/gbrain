**The delta latency check no longer fails a run whose machine plans queries slowly.**

### Fixed
- The perf test for `gbrain delta` compares each call with a fixed planning query run right beside it on the same database, instead of with a CPU loop and small reads. The old median limit failed on unchanged code: one commit read 0.61 and, rerun, 0.49 against a 0.55 ceiling. A 40% slower delta still fails.
