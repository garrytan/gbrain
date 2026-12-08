#!/bin/bash
# Port of fx45/run-builds.sh + run-pg-x45.sh (evidence 6c81b25513): PGLite x45 and PG x45, diagnostic settle.
cd /var/tmp/m3/fx45; export PATH=$HOME/.bun/bin:$PATH GBRAIN_TEST_WAIT_MULTIPLIER=4
B=/var/tmp/m3/fx45/scripts/build-fixture.ts
rm -rf fx-x45 fx-pg-x45 builds.rc
( /usr/bin/time -v nice -n 15 bun $B --out /var/tmp/m3/fx45/fx-x45 --pages 2000 --writes-per-page 135 > build-x45.log 2> build-x45.time ; echo "x45 rc=$?" >> builds.rc ) &
( /usr/bin/time -v nice -n 15 bun $B --out /var/tmp/m3/fx45/fx-pg-x45 --pages 2000 --writes-per-page 135 --pg-admin-url postgresql://postgres:postgres@localhost:55433/postgres --pg-db fx_pg_x45 > build-pg-x45.log 2> build-pg-x45.time ; echo "pgx45 rc=$?" >> builds.rc ) &
wait
touch builds.done
