#!/bin/bash
# EMBER-c1-157 item 1(i): source swap mutant on the card's recent_facts ids. Usage: swap.sh <tag> <arm...>
export PATH=/var/tmp/bun144/bun-linux-x64:$PATH
cd /code/garrytan/gbrain
tag=$1; shift
f=src/core/verbs/entity-card.ts
python3 - "$f" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read()
o="recent_facts: facts.slice(0, RECENT_FACTS_CAP).map(f => ({\n      id: String(f.id),"
n="recent_facts: facts.slice(0, RECENT_FACTS_CAP).map((f, i, all) => ({\n      id: String((i < 2 && all.length > 1 ? all[1 - i]! : f).id),"
assert s.count(o)==1; open(p,'w').write(s.replace(o,n))
PY
git diff -U1 -- $f > /var/tmp/c1/r2e/mut/swap-$tag.diff
for a in "$@"; do
  C1_ADDON=/var/tmp/c1/addon-v1b.node timeout 900 bash /var/tmp/c1/arm.sh $a /var/tmp/c1/r2e/mut/swap-$tag-$a.log test/engine-parity/c1-carry-entity-card-rows.test.ts >/dev/null 2>&1
  echo "swap-$tag [$a] $(grep -E '^ *[0-9]+ (pass|fail)' /var/tmp/c1/r2e/mut/swap-$tag-$a.log | tr '\n' ' ')"
done
git checkout -q -- $f; git status --short | wc -l
