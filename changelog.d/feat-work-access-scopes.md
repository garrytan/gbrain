**Four new access scopes for tokens that coordinate work and must never reach memory.**

### Added
- Added the scopes `work_read`, `work_claim`, `work_report` and `work_verify`. A token holding any of them, even next to `read` or `admin`, is refused every memory, page and admin operation, over MCP and on `POST /ingest`, and does not see those tools listed.
- A work scope is never stored beside another scope. If you ask for `read work_read`, only `work_read` is saved, and the command line says what it left out. Sources, private reads, path limits and delegation are dropped too, because a work connection uses none of them. An older gbrain on the same database therefore finds nothing to grant.
- Moving a client between memory and work, in either direction, removes the tokens and sign-in codes it already had. The client has to get a new token, and a client moved back to memory needs its source set again (`gbrain auth rescope --client <id> --scopes "read write" --sources <source>`). Its path limits, delegation limits and other brain come back as they were unless you set them in the same command. If the audit record of those limits is gone, the move is refused until you state them.
- A work connection can't read `gbrain://capabilities` or other MCP resources, and its welcome text leaves out the deployment's own instructions. Notifications it asked for before it was limited to work stop.
- No existing scope implies a work scope, and self-service registration cannot grant one. Existing tokens are unchanged.
- **Before you give anyone a work login, update every gbrain server that uses the database.** An older server still shows a work login its own scopes, whether the server is ready, and the address of the admin page. It shows no pages or memory and runs no tools for it.
