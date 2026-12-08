#!/bin/bash
cd /var/tmp/managed2/fx45; export PATH=$HOME/.bun/bin:$PATH
B=/var/tmp/managed2/fx45/scripts/build-fixture.ts
( /usr/bin/time -v bun $B --out /var/tmp/managed2/fx45/fx-x45 --pages 2000 --writes-per-page 135 > build-x45.log 2> build-x45.time ; echo "x45 rc=$?" >> builds.rc ) &
( /usr/bin/time -v bun $B --out /var/tmp/managed2/fx45/fx-pg-x10 --pages 2000 --writes-per-page 30 --pg-admin-url postgresql://postgres:postgres@localhost:55433/postgres --pg-db fx_pg_x10 > build-pg-x10.log 2> build-pg-x10.time ; echo "pgx10 rc=$?" >> builds.rc ) &
( /usr/bin/time -v bun $B --out /var/tmp/managed2/fx45/fx-pg-x45 --pages 2000 --writes-per-page 135 --pg-admin-url postgresql://postgres:postgres@localhost:55433/postgres --pg-db fx_pg_x45 > build-pg-x45.log 2> build-pg-x45.time ; echo "pgx45 rc=$?" >> builds.rc ) &
wait
touch /var/tmp/managed2/fx45/builds.done
