#!/usr/bin/env bash
# Runs the import tests that need PostgreSQL 17 with logical decoding: starts a throwaway pgvector container under its own
# name on a free loopback port, runs the four test files against it and removes the container and its volume however the run ends.
# It fails when the server does not start or a test that needs it is skipped. Needs docker and bun. Extra arguments go to `bun test` (for example -t 'SIGKILL').
# GBRAIN_TEST_IMPORT_SEED repeats the random part of a run; the seed is printed.
set -euo pipefail
cd "$(dirname "$0")/.."

name="gbrain-pg17-import-$$-$RANDOM"
report="$(mktemp)"
trap 'docker rm -f -v "$name" >/dev/null 2>&1 || true; rm -f "$report"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker run -d --rm --name "$name" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test \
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

main=test/pg17-source-reader.serial.test.ts
GBRAIN_TEST_PG17_URL="postgresql://postgres:postgres@127.0.0.1:$port/gbrain_test" \
  bun test test/canonical-diff.test.ts test/copied-rows.test.ts test/pg17-manifest.test.ts "$main" --reporter=junit --reporter-outfile="$report" "$@"

# The main file skips itself without a server, and a skipped test passes. A run that chose its own tests may skip the rest.
read -r tests skipped < <(sed -nE "s|^ *<testsuite name=\"$main\".* tests=\"([0-9]+)\".* skipped=\"([0-9]+)\".*|\1 \2|p" "$report") || true
if [ "${tests:-0}" -le "${skipped:-0}" ] || { [ $# -eq 0 ] && [ "$skipped" != 0 ]; }; then
  echo "$main ran $(( ${tests:-0} - ${skipped:-0} )) of ${tests:-0} tests; every one must run against PostgreSQL 17." >&2
  exit 1
fi
