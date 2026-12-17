**Short CLI runs now give pending Decide receipts and spend records time to finish before exit.**

### Fixed
- The CLI waits for receipts still being assembled and checks for rows added during a write. It keeps the existing 500 ms limit and no longer starts a follow-up write after that limit expires.
