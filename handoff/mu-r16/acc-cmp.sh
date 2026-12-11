#!/usr/bin/env bash
for f in test/access-labelled-only-fail-closed.test.ts test/access-member-personal-sources.test.ts test/access-owner-protected-sections-gst3058.test.ts test/access-ungranted-member-writes.test.ts test/access-writes.test.ts test/access-archived-personal-source.serial.test.ts test/access-member-personal-sources-as.serial.test.ts test/access-member-personal-sources-preview.serial.test.ts test/access-member-personal-sources.serial.test.ts; do
  for w in base:/var/tmp/wt-mu16 head:/code/garrytan/gbrain; do
    n=${w%%:*}; d=${w#*:}; log=/var/tmp/mu16/acc-$n-$(basename $f).log
    (cd $d && env -u DATABASE_URL -u GBRAIN_TEST_BACKEND timeout 600 bun test ./$f > $log 2>&1); echo "$n $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $log | tr -s ' \n' ' ')"
  done
done
echo ACCDONE
