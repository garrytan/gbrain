**A stalled download from GitHub no longer turns a CI run red.**

### Changed
- In CI, git now ends a fetch that stops moving data after 40 seconds instead of hanging until the step's time limit, and the checkout is tried again, with a pause before the second attempt.
- The secret scan and the CI health report download Git history without old file contents, which takes a fraction of the time. The scan reads the same commits.
- The nightly serial coverage job gets 60 minutes instead of 30. It ran 26 to 29 minutes on normal nights and was cancelled on a slower runner.
