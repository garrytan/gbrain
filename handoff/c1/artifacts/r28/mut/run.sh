#!/bin/bash
# usage: run.sh <name> <file> <python-old> <python-new>
cd /code/garrytan/gbrain
name=$1; f=$2
python3 - "$f" "$3" "$4" <<'PY'
import sys
p,old,new=sys.argv[1:4]
s=open(p).read()
assert s.count(old)==1, ('count', s.count(old))
open(p,'w').write(s.replace(old,new))
PY
C1_ADDON=/var/tmp/c1/addon-v1b.node bash /var/tmp/c1/arm.sh rust /var/tmp/c1/r28/mut/$name.log test/engine-parity/c1-carry-entity-saved-facts.test.ts >/dev/null 2>&1
git checkout -q -- "$f"
echo "== $name"; grep -E "^\((pass|fail)\)| pass$| fail$" /var/tmp/c1/r28/mut/$name.log | sed 's/engine parity: the saved facts of the entity a search names > //' | cut -c1-90 | sort -u
git status --short
