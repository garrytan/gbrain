**Four new access scopes for tokens that coordinate work and must never reach memory.**

### Added
- Added the scopes `work_read`, `work_claim`, `work_report` and `work_verify`. A token holding any of them, even next to `read` or `admin`, is refused every memory, page and admin operation, over MCP and on `POST /ingest`, and does not see those tools listed.
- A client granted a work scope can't get around that by asking for a narrower token, refreshing one or signing in for memory only. Adding a work scope to a client also cuts off the memory tokens it already had.
- No existing scope implies a work scope, and self-service registration cannot grant one. Existing tokens are unchanged.
