#!/bin/bash
# run the failing files on each parent and the merge
FILES="test/canonical-writer-inventory.test.ts test/eval-contradictions/no-valid-until-write.test.ts test/page-row-deleters-guard-6712.test.ts test/refresh-barrier-state-audit.test.ts test/remediation-command-resolution.test.ts test/schema-error-write-paths.test.ts test/scripts/serial-files.test.ts test/test-sprawl-ratchet-registry.test.ts test/write-attribution-legacy.test.ts test/yaml-load-bounded-only.test.ts test/migration-host-work-owed.test.ts test/ops-error-fixes-g3.test.ts"
for w in base9:/var/tmp/p9/wt-base9 base8:/var/tmp/p9/wt-base8 merge:/code/garrytan/gbrain-part9; do
  n=${w%%:*}; d=${w#*:}; mkdir -p /var/tmp/p9/m8/attr/$n
  for f in $FILES; do
    [ -f $d/$f ] || { printf '%s\t%s\tabsent\n' $n $f; continue; }
    (cd $d && timeout 600 bun test --timeout=120000 $f > /var/tmp/p9/m8/attr/$n/$(echo $f|tr / _).log 2>&1); rc=$?
    printf '%s\t%s\t%s\t%s\n' $n $f $rc "$(grep -E '^ *[0-9]+ fail$' /var/tmp/p9/m8/attr/$n/$(echo $f|tr / _).log | xargs)"
  done
  (cd $d && bun run typecheck > /var/tmp/p9/m8/attr/$n/typecheck.log 2>&1; printf '%s\ttypecheck\t%s\n' $n $?)
done
