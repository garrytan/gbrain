**A full CI run that fails in its fast unit tests ends red sooner and names the failing test.**

### Fixed
- When the fast unit tests of a full run fail, `ci-manifest.json` now lists the failing tests and is marked incomplete. It said "0 failing tests, complete".
- The native lock cells wait for the fast unit tests like the other slow lanes, so such a run ends red without waiting for them.
