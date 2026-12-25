<!-- behavior-change: write_wait_and_retry_11606 -->

### Fixed
- An agent whose save over MCP is accepted but not finished yet is no longer told it can simply retry when that could save the same thing twice. If its call named no `request_id`, the reply now says `retryable: false`, names the id gbrain gave the write, and says to check that write or repeat the call with that id. A call that did name a `request_id` stays safe to repeat.

### Added
- `edit_page`, `capture`, `add_timeline_entry`, `remember` and `forget` take `wait_ms` (up to 30000), as `put_page` already did, so an agent can wait for the save to finish instead of getting a pending answer. A `remember` batch shares one wait. These calls used to refuse it as an unknown parameter.
