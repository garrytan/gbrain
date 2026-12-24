**GBrain can now keep a record of who owns a piece of work, what proves it and what blocks it. It's off until you turn it on.**

It's for people who run several agents on the same projects with a Postgres brain. It's off because it needs Postgres, two programs that you start yourself, and a list of which repository belongs to which project. If you don't need it, there's nothing to do.

To turn it on, from a GBrain checkout:
1. Start `bun src/mcp/work-sweeper.ts --pg-dsn <postgres url>` and keep it running.
2. Write a routes file, a JSON list with `source_repo`, `project_id`, `isolation_domain` and `captain_principal` for each repository.
3. Give each agent a login. There's no command for this yet, so add a row to `work_principals`: `INSERT INTO work_principals (token_sha256, principal_id, role, scopes, project_id) VALUES (encode(sha256('<secret>'::bytea), 'hex'), 'worker-1', 'worker', '{work_read,work_claim,work_report}', '<project>');` One login needs the role `captain`, to create work. The login that checks the work needs the scope `work_verify`, and it can't be the worker's.
4. Add `bun src/mcp/work-server.ts --routes <file>` to each agent as an MCP server, with `GBWORK_PG_DSN` and `GBWORK_PRINCIPAL_TOKEN` set. `GBWORK_PG_DSN` holds the database password, and anyone who has it can read and change everything. If an agent shouldn't, start the server for it somewhere it can't read that setting, for example over SSH with a key that can only run this command.

To turn it off, stop both programs. The tables stay.

Known gap: if you create work without assigning it, `next_deadline_utc` is ignored without a message. Put the due time into `decision_context` until this is fixed.

### Added
- Added ten `work_*` tables (schema migration 361). They start empty, and existing tables are unchanged.
- Added a separate MCP server, `src/mcp/work-server.ts`, for tokens with the work scopes. It has no memory, page or admin tools.
- Added `src/mcp/work-sweeper.ts`, which frees work whose worker never started or went quiet.
- Moving a client from memory to work clears its operation list, profile and takes holders, and moving it back restores them. A client created for work gets the list a new memory client would have got. `gbrain auth rescope` and the admin API say which list applies and how to change it, as a preview and after the change.
- Before the two programs start, they apply every pending schema migration, not only this one.

### Fixed
- Takes holders named in `POST /admin/api/register-client` and `POST /admin/api/rescope-client` are now kept. Before, they were silently ignored. `world` isn't included unless you name it. Existing clients don't change.
