#!/bin/bash
# usage: c1-run.sh <addon> <dbname> <log>
A=$1; DB=$2; L=$3
docker exec p8-pg-pin psql -U postgres -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB" >/dev/null && \
docker exec p8-pg-pin psql -U postgres -d $DB -c "CREATE EXTENSION vector" >/dev/null || exit 98
cd /var/tmp/p8/wt-c1p && mkdir -p /var/tmp/p8/tmp && TMPDIR=/var/tmp/p8/tmp PGURL=postgresql://postgres:postgres@127.0.0.1:5442/$DB \
  /var/tmp/p8/scripts/pt.sh "$A" "$L" test/engine-parity/part8-rawvalue-final-red.test.ts test/engine-parity/part8-rawvalue-final-red-ext.test.ts test/engine-parity/part8-rawvalue-audit-gaps-red.test.ts
