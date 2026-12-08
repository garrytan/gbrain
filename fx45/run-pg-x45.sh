#!/bin/bash
cd /var/tmp/managed2/fx45; export PATH=$HOME/.bun/bin:$PATH GBRAIN_TEST_WAIT_MULTIPLIER=4
B=/var/tmp/managed2/fx45/scripts/build-fixture.ts
[ -f build-pg-x45.fail2.log ] || { mv build-pg-x45.log build-pg-x45.fail2.log; mv build-pg-x45.time build-pg-x45.fail2.time; }
rm -f pg-x45.done pg-x45.rc; rm -rf fx-pg-x45
/usr/bin/time -v bun $B --out /var/tmp/managed2/fx45/fx-pg-x45 --pages 2000 --writes-per-page 135 --pg-admin-url postgresql://postgres:postgres@localhost:55433/postgres --pg-db fx_pg_x45 > build-pg-x45.log 2> build-pg-x45.time
echo "pgx45 rc=$?" > pg-x45.rc; touch pg-x45.done
