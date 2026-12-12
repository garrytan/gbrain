#!/bin/bash
for c in a2f5fed0c2 ac76ed1dc3; do
  O=/var/tmp/p8/logs/stubfix/attr-$c; mkdir -p $O; : > $O/rc.txt; cd /var/tmp/p8/wt-$c
  while read f; do [ -f "$f" ] || { echo "NA $f" >> $O/rc.txt; continue; }; o=$O/$(echo $f | tr / _).log; env -u DATABASE_URL timeout 300 bun test --timeout=60000 "./$f" > "$o" 2>&1; echo "$? $f" >> $O/rc.txt; done < /var/tmp/p8/logs/stubfix/p8-own-red-final.txt
done
paste <(awk '{print $1}' /var/tmp/p8/logs/stubfix/attr-a2f5fed0c2/rc.txt) <(awk '{print $1}' /var/tmp/p8/logs/stubfix/attr-ac76ed1dc3/rc.txt) /var/tmp/p8/logs/stubfix/p8-own-red-final.txt
