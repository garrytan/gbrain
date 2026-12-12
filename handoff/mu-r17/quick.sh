#!/usr/bin/env bash
# usage: quick.sh <list> <tag>  pglite run, 6 parallel; prints failing files
cd ${WT:-/var/tmp/wt-mu17}
D=/var/tmp/mu17/q-$2; mkdir -p $D; : > $D/sum
export D
grep -v serial $1 | xargs -P${P:-6} -I{} bash -c 'f={}; l=$D/$(echo $f | tr / _).log; env -u DATABASE_URL -u GBRAIN_TEST_BACKEND timeout 600 bun test ./$f > $l 2>&1; echo "$f $? $(grep -E "^ *[0-9]+ pass" $l | awk "{print \$1}") $(grep -E "^ *[0-9]+ fail" $l | awk "{print \$1}")" >> $D/sum'
for f in $(grep serial $1); do l=$D/$(echo $f | tr / _).log; env -u DATABASE_URL -u GBRAIN_TEST_BACKEND timeout 600 bun test ./$f > $l 2>&1; echo "$f $? $(grep -E "^ *[0-9]+ pass" $l | awk '{print $1}') $(grep -E "^ *[0-9]+ fail" $l | awk '{print $1}')" >> $D/sum; done
awk '$2!=0' $D/sum
echo QUICKDONE $(wc -l < $D/sum)
