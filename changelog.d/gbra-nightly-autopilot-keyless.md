**The nightly run no longer fails in the autopilot log tests, and they no longer call paid models.**

### Fixed
- The autopilot progress and freeze tests start their daemon without provider keys. On the nightly lane, which keeps real keys, the daemon ran `propose_takes` with a paid model over all 400 test files and did not finish its cycle inside the test's wait.
