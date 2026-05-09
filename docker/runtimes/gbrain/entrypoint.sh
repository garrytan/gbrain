#!/usr/bin/env bash
# Memory container entrypoint. Idempotent: running an already-
# initialized container must be a no-op.
#
# Two-phase boot:
#   1. As root: chown /data; init Postgres data dir if first boot;
#      start Postgres temporarily to create the gbrain DB + extensions
#      and run `gbrain init --url …` to write the upstream config.
#   2. exec supervisord, which runs Postgres + `gbrain serve --http`
#      under the gbrain user.
set -euo pipefail

command -v gbrain >/dev/null \
  || { echo "[entrypoint] FATAL: gbrain missing from image" >&2; exit 1; }

# PUBLIC_URL is mothership-stamped — gbrain's OAuth issuer must match
# the URL clients use to reach /mcp, otherwise tokens fail validation.
if [ -z "${PUBLIC_URL:-}" ]; then
  echo "[entrypoint] FATAL: PUBLIC_URL env var is required (mothership-stamped). For an existing memory, re-provision via \`mix gbrain.runtime.upgrade gbrain\`." >&2
  exit 1
fi

# Fly mounts the tenant volume with uid 0; gbrain can't read/write
# /data without a chown. Idempotent across restarts.
chown -R gbrain:gbrain /data

PGDATA=/data/postgres
DB_NAME=gbrain
DB_USER=gbrain
PGPORT=5432

# First boot: init the cluster.
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[entrypoint] initializing Postgres cluster at $PGDATA"
  gosu gbrain /usr/lib/postgresql/16/bin/initdb -D "$PGDATA" \
    --auth-local=trust --auth-host=trust --username="$DB_USER"

  # Bind to loopback only — no inter-container exposure. Single-tenant
  # container, so the gbrain serve process and Postgres are the only
  # clients.
  cat >> "$PGDATA/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
port = $PGPORT
shared_buffers = 64MB
work_mem = 4MB
maintenance_work_mem = 32MB
max_connections = 20
fsync = on
EOF
fi

# Boot Postgres long enough to create the DB + extensions + run
# `gbrain init` if first boot. Done before exec supervisord so the
# init writes complete before serve can race on them.
gosu gbrain /usr/lib/postgresql/16/bin/pg_ctl -D "$PGDATA" -w -t 30 start

trap 'gosu gbrain /usr/lib/postgresql/16/bin/pg_ctl -D "$PGDATA" -m fast stop || true' EXIT

# Create DB if missing. createdb fails if it exists — that's idempotent.
PGPASSWORD="" gosu gbrain /usr/lib/postgresql/16/bin/psql \
  -h 127.0.0.1 -p "$PGPORT" -d postgres -U "$DB_USER" -tAc \
  "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1 \
  || gosu gbrain /usr/lib/postgresql/16/bin/createdb \
       -h 127.0.0.1 -p "$PGPORT" -U "$DB_USER" "$DB_NAME"

# Extensions are needed by gbrain's schema. Idempotent.
gosu gbrain /usr/lib/postgresql/16/bin/psql \
  -h 127.0.0.1 -p "$PGPORT" -d "$DB_NAME" -U "$DB_USER" \
  -c "CREATE EXTENSION IF NOT EXISTS vector;" \
  -c "CREATE EXTENSION IF NOT EXISTS pg_trgm;"

DATABASE_URL="postgresql://$DB_USER@127.0.0.1:$PGPORT/$DB_NAME"

# First-boot gbrain init writes /data/.gbrain/config.json with the
# Postgres connection. After that, `gbrain serve --http` reads it via
# loadConfig() — no env var dependency at serve time.
if [ ! -f /data/.gbrain/config.json ]; then
  echo "[entrypoint] running gbrain init against local Postgres"
  gosu gbrain bash -c "GBRAIN_HOME=/data HOME=/data gbrain init --url '$DATABASE_URL' --non-interactive"
else
  echo "[entrypoint] gbrain already initialized — skipping init"
fi

# Stop our temporary Postgres. supervisord will start its own.
gosu gbrain /usr/lib/postgresql/16/bin/pg_ctl -D "$PGDATA" -m fast stop
trap - EXIT

echo "[entrypoint] handing off to supervisord"
exec /usr/bin/supervisord -n -c /etc/supervisor/conf.d/services.conf
