**On the Rust engine too, you can see which addresses use each of your keys.**

### Added
- `gbrain serve --http` on the Rust engine writes down for every call it lets in which key it used, from which address, what the client calls itself and whether it worked. `GET /admin/api/requests` and `GET /admin/api/requests/addresses?agent=<key>` answer as they do on PostgreSQL and PGLite, for the owner's sign-in only: start the server with `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` for that.
- The log is a file on your computer that only you can read. It is in neither the brain nor its backups. Calls are deleted after 90 days, or after what `cycle.purge.mcp_request_log_retention_days` says; that setting now works on this engine and comes along when a brain moves.
