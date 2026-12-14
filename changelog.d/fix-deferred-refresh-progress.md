**Write receipts now show when a checkout refresh is holding up a write.**

### Fixed
- Polling the original request shows the linked refresh phase, whether it has released the write and whether a resume attempt was recorded. A known refresh wait no longer looks like an unexplained stall after two minutes. Release is not a commit.
