**Nightly failure tracking no longer lets a broad known-red rule hide unrelated failures, and busy-agent soak checks now follow accepted pending writes and queued git commits to completion.**

### Fixed
- Tightened nightly failure matching so a known-red row only covers a failed job when every failure annotation matches and all annotations were read completely, removing the expired broad busy-agent row and rejecting step-name signatures during validation.
- Updated the busy-agent soak harness to follow accepted pending write receipts instead of treating them as refusals, and to wait for open persistence requests and queued git commits before verifying the cursor during recovery.
