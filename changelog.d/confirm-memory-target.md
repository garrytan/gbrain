---
important: security
---
**`confirm_memory` answers a connection only about what that connection reads.**

### Fixed
- `confirm_memory` now looks up a fact, take or page with the calling connection's own reads, also with `dry_run`. A ref outside them answers `not_found`, like a ref that names nothing. Confirming on the brain host with `gbrain trust confirm` works as before.

<!-- behavior-change: confirm_memory_target -->
