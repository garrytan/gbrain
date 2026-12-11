#!/usr/bin/env bash
DB='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test'
for f in test/access-labelled-only-fail-closed.test.ts test/access-member-facts.test.ts test/access-member-personal-sources.test.ts test/access-owner-protected-sections-gst3058.test.ts test/access-ungranted-member-writes.test.ts test/access-writes.test.ts; do
  for w in base:/var/tmp/wt-mu16 head:/code/garrytan/gbrain; do
    n=${w%%:*}; d=${w#*:}; log=/var/tmp/mu16/pgc-$n-$(basename $f).log
    (cd $d && env DATABASE_URL=$DB GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKEND=postgres timeout 600 bun test ./$f > $log 2>&1); echo "$n $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ') | $(grep '^(fail)' $log | sed 's/ \[[0-9.]*ms\]//' | md5sum | cut -c1-8)"
  done
done
echo PGDONE
