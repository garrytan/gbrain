#!/bin/bash
cd /var/tmp/p9/wt-fb
L=/var/tmp/p9/b1/fb
F=src/core/engine-swap/failback-copy.ts
git checkout b9e1066122~1 -- $F
$L/run.sh $L/item4-revertred.log pg test/engine-swap-failback.test.ts
git checkout b9e1066122 -- $F
git status --short > $L/final-status-after-revert.txt
S=1 $L/run.sh $L/final-failback-pg.log pg test/engine-swap-failback.test.ts test/engine-swap-failback-cli.test.ts test/engine-swap-failback-sequence.test.ts
$L/run.sh $L/final-serial-run.log rust test/engine-swap-run.serial.test.ts
S=2 $L/run.sh $L/final-serial-run-pg.log pg test/engine-swap-run-postgres.serial.test.ts
echo DONE > $L/final.done
