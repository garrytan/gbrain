**An optional work graph that records who owns a piece of work, what proves it and what blocks it. Nothing starts it automatically.**

### Added
- Added ten `work_*` tables (schema migration 361). They start empty, and existing tables are unchanged.
- Added a separate MCP server, `src/mcp/work-server.ts`, for tokens with the work scopes. It has no memory, page or admin tools.
- Added `src/mcp/work-sweeper.ts`, which frees work whose worker never started or went quiet.
- Moving a client from memory to work clears its operation list, profile and takes holders, and moving it back restores them. A client created for work gets the list a new memory client would have got. `gbrain auth rescope` and the admin API say which list applies and how to change it, as a preview and after the change.
- Both programs need Postgres and must be started by an operator. Before they start they apply every pending schema migration, not only this one.

### Fixed
- Takes holders named in `POST /admin/api/register-client` and `POST /admin/api/rescope-client` are now kept. Before, they were silently ignored. `world` isn't included unless you name it. Existing clients don't change.
