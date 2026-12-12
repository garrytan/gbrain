#!/usr/bin/env bash
# add-lanes.sh <lane-cov-log>: inserts unlaned files into test/postgres-unit-arms.txt (sorted, LC_ALL=C)
set -e; cd /code/garrytan/gbrain
f=test/postgres-unit-arms.txt
new=$(grep -o "^FAIL \[postgres_arm_unlaned\]: [^:]*" "$1" | awk '{print $3}' | sort -u)
python3 - "$f" $new <<'PY'
import sys
p=sys.argv[1]; add=sys.argv[2:]
lines=open(p).read().split('\n')
hdr=[l for l in lines if l.startswith('#')]; body=[l for l in lines if l and not l.startswith('#')]
# keep header position: header lines are at top
assert lines[:len(hdr)]==hdr, 'header not contiguous at top'
body=sorted(set(body)|set(add), key=lambda s: s.encode())
open(p,'w').write('\n'.join(hdr+body)+'\n')
print('added',len(add))
PY
