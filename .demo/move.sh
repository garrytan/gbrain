[ "$DATABASE" = pglite ] || docker exec "$SERVICE" psql -U postgres -d gbrain_test -qc 'create table t(i int)' -c 'insert into t select generate_series(1,20000)'
test $DATABASE = postgres
