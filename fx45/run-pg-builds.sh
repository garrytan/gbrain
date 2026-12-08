#!/bin/bash
cd /var/tmp/managed2/fx45; export PATH=$HOME/.bun/bin:$PATH GBRAIN_TEST_WAIT_MULTIPLIER=4
B=/var/tmp/managed2/fx45/scripts/build-fixture.ts
rm -f pg-builds.done pg-builds.rc
for n in 10:30 45:135; do x=${n%%:*}; w=${n##*:}
  rm -rf fx-pg-x$x
  /usr/bin/time -v bun $B --out /var/tmp/managed2/fx45/fx-pg-x$x --pages 2000 --writes-per-page $w --pg-admin-url postgresql://postgres:postgres@localhost:55433/postgres --pg-db fx_pg_x$x > build-pg-x$x.log 2> build-pg-x$x.time
  echo "pgx$x rc=$?" >> pg-builds.rc
done
touch pg-builds.done
