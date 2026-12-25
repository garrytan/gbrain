---
kind: fix
---
gbrain upgrade and gbrain post-upgrade now exit non-zero when the database migrations fail, and the summary says Migrations: failed with the command to run. Before, the summary could say Migrations: complete and the exit code was 0. On a source clone, a bun install that fails after Git moved the clone is now a failed upgrade, and the next gbrain upgrade finishes it. With --stop-mcp on a local PGLite brain, the MCP servers agent harnesses started are stopped before the migrations instead of after them. A script that checks the exit code of gbrain upgrade or gbrain post-upgrade can now see a failure it did not see before.
