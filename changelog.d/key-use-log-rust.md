**On the Rust engine too, you can see which addresses use each of your keys.**

### Added
- `gbrain serve --http` on the Rust engine writes down for every call it lets in which key it used, from which address, what the client calls itself and whether it worked. `GET /admin/api/requests` and `GET /admin/api/requests/addresses?agent=<key>` answer as they do on PostgreSQL and PGLite, for the owner's sign-in only: start the server with `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` for that.
- The log is a file on your computer that only you can read. It is in neither the brain nor its backups. Calls are deleted after 90 days, or after what `cycle.purge.mcp_request_log_retention_days` says; that setting now works on this engine and comes along when a brain moves.
- On every engine: when somebody tries a key you revoked, or a key calls more often than its rate limit allows, you see that with the address, at most once a minute for each address. Such a try counts in no number of requests and in no error rate. The start of a session and reading resources count as calls too.
- On every engine: two keys with the same name can be told apart. Each call has the `token_id` of its key, `GET /admin/api/requests/addresses` lists them in `token_ids`, and both calls take `&token_id=`.
- An upgrade on PostgreSQL while a backup runs keeps no agent waiting: the new columns of the request log wait for the backup in turns of two seconds and let every call through in between. If the backup takes longer than a minute, the upgrade stops, says so, and goes on when you start it again. Found by @DaCal90.
