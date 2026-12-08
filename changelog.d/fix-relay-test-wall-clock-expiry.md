**Keep relay reconciler and security tests passing at any system date.**

### Fixed
- Anchor relay reconciler test timestamps and resolved file mtimes to the active test clock so queued messages never expire after a calendar date passes.
- Align relay catalog and security test fixtures to a consistent test clock instead of mixing fixed dates with current system time.
