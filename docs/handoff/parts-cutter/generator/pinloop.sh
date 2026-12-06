#!/bin/bash
# pinloop.sh: place, then pin every fresh-init closure node placed after part 5.1 into 5.1, until none is late.
cd /var/tmp/trunk2/r5
for i in 1 2 3 4 5 6; do
  PYTHONHASHSEED=0 python3 -I cutter/place.py . ${CAP:-4900} > rounds/cur-place.out 2>&1 || { tail -3 rounds/cur-place.out; exit 1; }
  python3 -I cutter/c1path.py . > rounds/cur-c1path.out || exit 1
  n=$(python3 -c "import json;print(len(json.load(open('c1late.json'))))")
  echo "iter $i late=$n $(head -1 rounds/cur-place.out)"
  [ "$n" = 0 ] && break
  python3 -c "
import json
for x in json.load(open('c1late.json')): print(f'pin\t{x}\t5.1\tfresh-init closure: lands with part 5.1')" >> overrides.tsv
done
awk -F'\t' '{split($5,a,"="); if (a[2]>4950) print "OVER", $1, a[2]}' rounds/cur-place.out
grep -E "^path|closure A1" rounds/cur-c1path.out
python3 cutter/implcheck.py . | tail -1
