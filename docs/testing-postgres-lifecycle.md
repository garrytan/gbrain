# Postgres test database lifecycle


The sequential E2E runner requires Python 3 for standard-library XML validation
of Bun's native JUnit reports. CI and the local Docker runner provide it; direct
host runs must have `python3` on `PATH` before launching tests.

`setupDB()` clears rows while preserving physical schema. Fixtures that seed
fixed legacy-width text vectors use `setupLegacyEmbeddingDB()` instead: it
establishes the canonical test shape after clearing the database, including
facts and takes, so a preceding CLI-init test cannot change their assumptions.
Custom-dimension and migration tests continue using ordinary `setupDB()`.
For fixtures testing schema/index creation or source-scoped cleanup, preserve
that lifecycle and derive incidental text-vector widths from the database.

You are responsible for spinning up and tearing down the test Postgres container.
Do not leave containers running after tests. Run E2E tests without asking
permission whenever a relevant suite exists: the lifecycle takes seconds, and
skipping with "DATABASE_URL unset" is a silent regression, not caution.

1. **Check for `.env.testing`** — if missing, copy from sibling worktree.
   Read it to get the DATABASE_URL (it has the port number).
2. **Check if the port is free:**
   `docker ps --filter "publish=PORT"` — if another container is on that port,
   pick a different port (try 5435, 5436, 5437) and start on that one instead.
3. **Start the test DB:**
   ```bash
   docker run -d --name gbrain-test-pg \
     -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres \
     -e POSTGRES_DB=gbrain_test \
     -p 127.0.0.1:PORT:5432 pgvector/pgvector:pg16
   ```
   Ready check: `docker exec gbrain-test-pg pg_isready -U postgres`
4. **Bootstrap the schema** (required — fresh containers have no `oauth_clients`,
   `mcp_request_log`, `pages` etc.; tests like `serve-http-oauth.test.ts` will fail
   with `relation "oauth_clients" does not exist` if you skip this):
   ```bash
   DATABASE_URL=postgresql://postgres:postgres@localhost:PORT/gbrain_test \
     bun run src/cli.ts doctor --json > /dev/null 2>&1
   ```
   `gbrain doctor` triggers `initSchema()` on first connect, which is the canonical
   way to bring a fresh DB to head. `apply-migrations --yes` alone does NOT seed
   the base schema — it runs ALTER-style migrations on top of `initSchema`. Tests
   that bypass the engine (raw `execSync`-spawned `auth register-client`) hit the
   schema directly and need this step to have run first.
5. **Run E2E tests:**
   `DATABASE_URL=postgresql://postgres:postgres@localhost:PORT/gbrain_test bun run test:e2e`
6. **Tear down immediately after tests finish (pass or fail):**
   `docker stop gbrain-test-pg && docker rm gbrain-test-pg`

Never leave `gbrain-test-pg` running. If you find a stale one from a previous run,
stop and remove it before starting a new one. If `.env.testing` is missing, copy
it from a sibling worktree: `find ../ -maxdepth 2 -name .env.testing -print -quit`.


[Return to testing guide](TESTING.md#e2e-test-db-lifecycle-always-follow-this).
