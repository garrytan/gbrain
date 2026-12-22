#!/usr/bin/env bash
# Runs the import tests that need PostgreSQL 17 with logical decoding: starts a throwaway pgvector container under its own
# name on a free loopback port, runs the four test files against it and removes the container and its volume however the run ends.
# It fails when the server does not start. Needs docker and bun. Extra arguments go to `bun test` (for example -t 'SIGKILL');
# after `--` they are the whole command to run against the server instead.
# GBRAIN_TEST_IMPORT_SEED repeats the random part of a run; the seed is printed.
set -euo pipefail
cd "$(dirname "$0")/.."

name="gbrain-pg17-import-$$-$RANDOM"
trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker run -d --rm --name "$name" -p 127.0.0.1::5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=gbrain_test \
  pgvector/pgvector:pg17@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061 \
  -c wal_level=logical -c max_replication_slots=20 -c max_wal_senders=20 >/dev/null
port="$(docker port "$name" 5432/tcp | head -n1 | sed 's/.*://')"

# The image restarts the server once while it initializes; only the final server answers over TCP.
ready=0
for _ in $(seq 1 120); do
  if docker exec "$name" psql -h 127.0.0.1 -U postgres -d gbrain_test -qAtc 'SELECT 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.5
done
if [ "$ready" != 1 ]; then
  echo "PostgreSQL did not start in the container; its log follows." >&2
  docker logs "$name" >&2
  exit 1
fi
docker exec "$name" psql -h 127.0.0.1 -U postgres -d gbrain_test -qAtc 'SELECT version()'

if [ "${1:-}" = -- ]; then shift
else set -- bun test --timeout=180000 test/canonical-diff.test.ts test/copied-rows.test.ts test/pg17-manifest.test.ts test/pg17-source-reader.serial.test.ts "$@"; fi
GBRAIN_TEST_PG17_URL="postgresql://postgres@127.0.0.1:$port/gbrain_test" GBRAIN_TEST_REQUIRE_PG17=1 "$@"
