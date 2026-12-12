#!/bin/bash
# Finish line round 11: box ledger (master and head, DATABASE_URL alone), pt34+extra on a clean DB with the head addon, gates, census.
L=/var/tmp/p8/logs; PG=postgresql://postgres:postgres@127.0.0.1:5442
cd /var/tmp/p8/wt-master && echo "master $(git rev-parse --short=10 HEAD)" && DATABASE_URL=$PG/gbrain_test_p8_box11m GBRAIN_TEST_ALLOW_DATABASE_URL=1 timeout 1200 bun test --timeout=120000 test/migration-host-work-owed.test.ts > $L/box11-master.log 2>&1; echo "box master rc=$? $(grep -E '^\s*[0-9]+ (pass|fail)' $L/box11-master.log | tr -s ' \n' ' ')"
cd /var/tmp/p8/wt && echo "head $(git rev-parse --short=10 HEAD)" && DATABASE_URL=$PG/gbrain_test_p8_box11h GBRAIN_TEST_ALLOW_DATABASE_URL=1 timeout 1200 bun test --timeout=120000 test/migration-host-work-owed.test.ts > $L/box11-head.log 2>&1; echo "box head rc=$? $(grep -E '^\s*[0-9]+ (pass|fail)' $L/box11-head.log | tr -s ' \n' ' ')"
PGURL=$PG/gbrain_test_p8_fin11 bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-d1.node $L/final11-pt34.log $(cat /var/tmp/p8/list34.txt) | tail -1
PGURL=$PG/gbrain_test_p8_fin11 bash /var/tmp/p8/scripts/pt.sh /var/tmp/p8/addons/p8-d1.node $L/final11-d1extra.log $(cat /var/tmp/p8/list-d1extra.txt) | tail -1
PART5_RULE409_REACHABLE_PRODUCT=1 bash /var/tmp/p8/scripts/gates.sh /var/tmp/p8/wt gates11; cat $L/gates11/SUMMARY
cd /var/tmp/p8/wt && env -u DATABASE_URL PART5_RULE409_REACHABLE_PRODUCT=1 bash scripts/ci-census-tests.sh --run > $L/census11.log 2>&1; echo "census rc=$?"; tail -5 $L/census11.log
