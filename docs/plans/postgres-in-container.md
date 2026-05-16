# Plan: Postgres-in-container (replace PGLite in the hosted runtime)

**Status:** scoping 2026-05-15. Implementation lands today, ships with the launch image tomorrow (2026-05-16). Targets the openclaw runtime only (`docker/runtimes/openclaw/`). gbrain CLI's PGLite backend stays intact upstream — we just stop using it inside hosted tenant containers.

## What we just confirmed in production

PGLite (Postgres-on-WASM) is single-writer by design. When Claude Sonnet 4.6 emits parallel `tool_use` blocks for independent brain writes (the "create 10 person pages from these news stories" shape), `gbrain serve` receives them concurrently and PGLite corrupts the data dir mid-write:

```
unexpected data beyond EOF in block 0 of relation base/5/16806
```

The corruption is visible in the openclaw session JSONL on disk. After it fires every subsequent `gbrain` invocation dies opening PGLite. The postmaster.pid stale-lock cleanup we added to `entrypoint.sh` earlier today only handles the *crash-with-stale-lock* shape — it doesn't help once the data dir itself is corrupt. This failure will fire for every customer's first real batch workload.

## Architecture decision: one Postgres per container

Each tenant container runs its own real PostgreSQL 16 server, supervised by supervisord, talking to `gbrain` over a unix socket inside the volume. Postgres + gbrain share the `gbrain` uid; nothing leaves the trust boundary.

**Rejected — shared Fly Postgres cluster.** Would require either expanding `@tenant_env_allowlist` (see `lib/gbrain/machines.ex`) with a per-tenant `DATABASE_URL` carrying a real credential, or running a credential-stripping proxy. Both are roughly a week of work and both *widen* the secret blast radius. A bad query in one tenant could also stall vacuum / replication for everyone. Skip.

**Rejected — keep PGLite, serialize writes upstream.** The agent emits parallel `tool_use` blocks by design; serializing them in `gbrain serve` either slows the agent down by an order of magnitude or requires a queue per backend. Real Postgres gets us MVCC for free.

**Per-tenant Postgres wins because:**
- Zero new secret surface — the `postgres` and `gbrain` processes are inside the same trust boundary, communicating over a unix socket on the tenant's own volume. No password file, no `pg_hba` entries beyond `local all all trust`, no `DATABASE_URL` env var to leak.
- No network hop. Unix-socket Postgres is sub-millisecond per op.
- One tenant's vacuum / bad plan / OOM doesn't touch any other tenant.
- Matches the per-tenant-Fly-app blueprint we already follow — same blast radius as everything else under `/data`.
- The Fly volume *is* the backup story. Volume snapshot = Postgres backup.

## What gets baked into the image

`docker/runtimes/openclaw/Dockerfile` — additions only.

1. **APT package: `postgresql-16` and `postgresql-client-16`.** Add the PostgreSQL APT repo + key in the same `RUN` block as the existing `apt-get install`, install both packages, then **disable Debian's default cluster** (`pg_dropcluster --stop 16 main`) — Debian's `postgresql-common` auto-creates a 5432 cluster at install time and we don't want it touching anything. The binaries we actually call (`initdb`, `postgres`, `pg_isready`, `pg_ctl`) live at `/usr/lib/postgresql/16/bin/` — call them by full path.

2. **No new user.** Postgres has zero opinions about its uid — it just demands that whoever owns the data dir is the same uid that runs `postgres`. We run as `gbrain`. Do **not** chown anything to `postgres:postgres`. Debian's postinst creates a `postgres` user; we ignore it.

3. **supervisord program: `[program:postgres]`.** Added to `supervisord.conf`. Mirrors the existing `[program:openclaw-gateway]` block:
   - `user=gbrain`
   - `priority=1` — must come up before `[program:openclaw-gateway]` (currently priority 5). Supervisord starts programs in priority order.
   - `command=/usr/lib/postgresql/16/bin/postgres -D /data/.gbrain/pg -k /data/.gbrain/pg/sock`
   - `autorestart=true`, `startsecs=3`
   - `stdout_logfile=/dev/stdout` / `stderr_logfile=/dev/stderr` — straight to docker-logs, no rotation, no disk usage.

4. **Entrypoint bootstrap** (`entrypoint.sh`, inside the existing `runuser -u gbrain` block, replacing the current PGLite init):
   - `mkdir -p "$HOME/.gbrain/pg/sock"`
   - If `/data/.gbrain/pg/PG_VERSION` doesn't exist:
     - `umask 0077` — every file initdb creates must be 0600/0700
     - `/usr/lib/postgresql/16/bin/initdb -D /data/.gbrain/pg --encoding=UTF8 --locale=C --auth-local=trust --no-instructions`
     - Write a minimal `postgresql.conf.local` (see "Resource sizing"), `include` it from `postgresql.conf`
     - Create the `gbrain` database via `postgres --single` (no server boot needed)
   - Replace `gbrain init --pglite` with `gbrain init --url "postgresql:///gbrain?host=/data/.gbrain/pg/sock"` — libpq's `host=<dir>` form means unix socket, not TCP.
   - **Do not start Postgres in the entrypoint phase.** supervisord owns lifecycle. The entrypoint's job is only to make sure the data dir exists and is initdb'd.

5. **Postgres listens on unix socket only, no TCP.** `postgresql.conf` sets `listen_addresses = ''`. The only access path is the unix socket inside the volume. No port to firewall, no `pg_hba.conf` complexity (`local all all trust` is the whole story).

## Volume layout under `/data/.gbrain/`

**Goes away:**
- `brain.pglite/` (PGLite data dir)
- `brain.pglite.broken.<ts>/` (rotated-aside corrupt copies)
- `config.json` (PGLite's "engine choice + DB path" file — Postgres mode is configured via the URL passed to `gbrain init`)

**New:**
- `/data/.gbrain/pg/` — Postgres data directory. Mode `0700`, owned `gbrain:gbrain`.
- `/data/.gbrain/pg/sock/` — unix socket directory. Mode `0700`, owned `gbrain:gbrain`. Postgres creates `.s.PGSQL.5432` here when it boots.

**Stays unchanged:** `/data/.openclaw/*`, `/data/AGENTS.md`, `/data/bootstrap-agents-md.log`, the package-manager caches.

The Dockerfile's `VOLUME /data/.gbrain` sub-volume signal stays correct. Update the inventory comment block to reflect the new layout.

## Migration of existing staging harnesses

Three harnesses on staging: 40, 41, 42 — all PGLite. No production customers yet. Wipe + reprovision is acceptable.

```sh
# On the staging mothership, for each id in 40 41 42:
mix gbrain.harness.delete HARNESS=$id --skip-stripe

# Build + publish the new runtime image
mix gbrain.runtime.publish openclaw

# Re-provision through the UI or via mix shell.
```

No data export step — staging brains carry no content we care about.

## Cleanup of PGLite-specific code

Becomes dead with this change:

- `entrypoint.sh` PGLite init block (`gbrain init --pglite`).
- `entrypoint.sh` postmaster.pid stale-lock cleanup added earlier today — real Postgres handles stale postmaster.pid via its own crash-recovery; we shouldn't be touching it from a shell script. Delete.
- The `pglite at $HOME/.gbrain/brain.pglite` reference inside the bootstrap-AGENTS.md prompt string. Reword to `postgres at /data/.gbrain/pg`.
- `Dockerfile` inventory comment block listing `brain.pglite/`, `brain.pglite.broken.<ts>/`, `config.json`. Replace with `pg/` + `pg/sock/`.
- `test/gbrain/runtime_images_test.exs` line that mentions "gbrain pglite" in a comment. Reword to "gbrain Postgres".

`lib/gbrain/harnesses/open_claw.ex` and the rest of `lib/gbrain/harnesses/` have nothing PG-specific to touch — the chat path doesn't know about the backend. `lib/gbrain/infra/gbrain.ex` calls `gbrain doctor`, which works the same against either backend.

## Healthcheck implications

Postgres has to be `pg_isready` before the openclaw gateway boots, because the gateway calls into the `openclaw-to-gbrain-host` plugin which calls `gbrain` which connects to PG.

**Solution:** supervisord priority ordering. `[program:postgres]` at priority 1, `[program:openclaw-gateway]` at priority 5. `startsecs=3` on postgres means the gateway waits 3+ seconds after postgres comes up. For a unix-socket postgres, that's plenty.

If empirically we see boot-order flakes on staging, add a wrapper script for `[program:openclaw-gateway]` that does `until pg_isready -h /data/.gbrain/pg/sock; do sleep 0.1; done` before exec'ing the gateway. **Don't add it speculatively.**

The Dockerfile's `HEALTHCHECK` keeps probing openclaw's `/healthz`. If Postgres dies mid-life, the existing L2 probe will see chat fail and the mothership will mark the harness `:degraded`. A future L2 probe could explicitly hit PG; not in scope here.

## Resource sizing

Current plan: `shared-cpu-4x` + 6 GB RAM. Single-tenant, low concurrency.

`postgresql.conf.local` (entrypoint writes on first init):

```
listen_addresses = ''
unix_socket_directories = '/data/.gbrain/pg/sock'
unix_socket_permissions = 0700
max_connections = 20
shared_buffers = 256MB
effective_cache_size = 1GB
work_mem = 16MB
maintenance_work_mem = 64MB
wal_level = minimal
max_wal_senders = 0
fsync = on
synchronous_commit = on
checkpoint_completion_target = 0.9
log_min_duration_statement = 1000ms
log_line_prefix = '%t [%p] '
```

Skip extensions. ~500 MB resident in steady state on a 6 GB machine.

## Verification plan

After deploy, on a freshly-provisioned harness against the new image:

1. **Persistence loop A — the workload that broke PGLite.** Send "create 10 person pages from these news stories" via chat. Confirm all 10 land via `gbrain list pages --kind person`.

2. **Persistence loop B — survive machine recreate.** `GBrain.Harnesses.recreate_machine(harness)`. Confirm all 10 still there afterward.

3. **WAL replay correctness — crash recovery.** Send a chat that triggers a long batch write; `pkill -9 postgres` mid-write; supervisord restarts it; verify a consistent state with no corruption.

4. **Sanity grep.** `grep -rni pglite docker/runtimes/openclaw/` returns no matches.

## What this plan is NOT doing

- No shared cluster.
- No proxy.
- No streaming replication / `pg_basebackup` / hot standby.
- No PITR. Default WAL retention.
- No `gbrain sync --watch` markdown mirror. Postgres data files are binary like PGLite was. If we want pages-as-files on disk, that's a separate background process — follow-up polish.
- No PGLite removal upstream. `gbrain init --pglite` keeps working for local-dev users.
- No nightly `pg_dump`. The volume itself is the backup.

## Open questions (answered)

- **PostgreSQL major version pin?** PG 16 (current Debian stable). Locked at apt-install.
- **WAL retention?** Defaults. Single-tenant, no replicas, no PITR.
- **Logging volume?** stderr → supervisord → docker logs → Fly. No log file on the volume.
- **Backup story?** The Fly volume IS the backup. Nightly `pg_dump` is polish, not in this slice.
- **"See files on the volume"?** Postgres data files are binary, opaque to humans, just like PGLite was. If the operator wants browsable state on disk, that's `gbrain sync --watch` (separate background process that mirrors pages to markdown). Follow-up.

## Permissions and ownership — the part most likely to bite us

Postgres refuses to start if the data dir isn't mode `0700` owned by the uid running `postgres`. Our container runs as `gbrain`.

Sequence the entrypoint runs:

```sh
# As root:
chown -R gbrain:gbrain /data     # existing, unchanged

runuser -u gbrain -- bash <<'GBRAIN_PHASE'
set -euo pipefail
export HOME=/data
umask 0077                       # <-- easy to forget; without it initdb files land at 0644

mkdir -p "$HOME/.gbrain/pg/sock"

if [ ! -f "$HOME/.gbrain/pg/PG_VERSION" ]; then
  /usr/lib/postgresql/16/bin/initdb -D "$HOME/.gbrain/pg" \
    --encoding=UTF8 --locale=C --auth-local=trust --no-instructions

  cat > "$HOME/.gbrain/pg/postgresql.conf.local" <<'CONF'
  # … the override block from "Resource sizing" above …
CONF
  echo "include 'postgresql.conf.local'" >> "$HOME/.gbrain/pg/postgresql.conf"

  /usr/lib/postgresql/16/bin/postgres --single -D "$HOME/.gbrain/pg" postgres \
    <<< 'CREATE DATABASE gbrain;'
fi

gbrain init --url "postgresql:///gbrain?host=$HOME/.gbrain/pg/sock"
GBRAIN_PHASE

exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
```

The lines that matter for "doesn't faceplant":
- `chown -R gbrain:gbrain /data` runs as root (existing behavior, do not move).
- `runuser -u gbrain --` for everything that writes the data dir.
- `export HOME=/data` inside the runuser block (per invariant #3 in `docs/runbooks/harness-runtime-invariants.md`).
- `umask 0077` inside the runuser block, before initdb.
- supervisord's `[program:postgres]` block has `user=gbrain`.

Failure modes (all loud — postgres crashloops with these visible in docker logs):
- `data directory ... has invalid permissions` — umask was wrong
- `could not change directory to ...: Permission denied` — chown didn't reach
- `FATAL: data directory ... has wrong ownership` — initdb ran as wrong uid

## Implementation order

1. Update `docker/runtimes/openclaw/Dockerfile` — add PG apt repo + install, drop default cluster, update inventory comment block.
2. Update `docker/runtimes/openclaw/supervisord.conf` — add `[program:postgres]` at priority 1.
3. Update `docker/runtimes/openclaw/entrypoint.sh` — replace PGLite bootstrap with Postgres bootstrap; remove postmaster.pid stale-lock block; reword AGENTS.md prompt.
4. Update `test/gbrain/runtime_images_test.exs` — comment wording fix.
5. `mix gbrain.runtime.build openclaw` locally; smoke-test with `docker run` against a fresh volume.
6. `mix gbrain.runtime.publish openclaw`.
7. Wipe + reprovision staging harnesses 40, 41, 42.
8. Run the verification plan.
9. Ship.
