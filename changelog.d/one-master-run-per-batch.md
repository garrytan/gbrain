**Landing several changes in a row no longer starts a full test run for each one.**

### Changed
- For contributors: when a newer commit reaches `master`, it takes over from the test runs of the older one, so only the newest commit of a batch is tested to the end. A release commit always keeps its own runs.
