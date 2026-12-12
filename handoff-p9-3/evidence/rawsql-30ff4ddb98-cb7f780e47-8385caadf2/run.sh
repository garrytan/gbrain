#!/bin/bash
R=/var/tmp/p9/rawsql; A=/var/tmp/p9/addon-m8.node
( bash /var/tmp/p9/run-sweep.sh /var/tmp/p9/wt-rs-30ff4ddb98 $A postgresql://postgres:postgres@127.0.0.1:5454/gbrain_test_s0 $R/list.txt $R/30ff4ddb98
  bash /var/tmp/p9/run-sweep.sh /var/tmp/p9/wt-rs-8385caadf2 $A postgresql://postgres:postgres@127.0.0.1:5454/gbrain_test_s0 $R/list.txt $R/8385caadf2 ) &
bash /var/tmp/p9/run-sweep.sh /var/tmp/p9/wt-rs-cb7f780e47 $A postgresql://postgres:postgres@127.0.0.1:5455/gbrain_test_s0 $R/list.txt $R/cb7f780e47 &
wait; for h in 30ff4ddb98 cb7f780e47 8385caadf2; do echo "$h $(cat $R/$h/summary.tsv)"; done
