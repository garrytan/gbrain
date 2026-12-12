#!/bin/bash
# usage: sweep4.sh <list> <workers>: one file per bun process, append to rc-solo.txt
O=/var/tmp/p8/logs/stubfix/sweep-p8; L=$1; W=$2
cd /code/gbrain-p8 || exit 2
cat "$L" | xargs -P "$W" -I{} bash -c 'f={}; o='"$O"'/solo-$(echo $f | tr / _).log; env -u DATABASE_URL timeout 300 bun test --timeout=60000 "./$f" > "$o" 2>&1; echo "$? $f"' >> "$O/rc-solo.txt"
echo "done $(wc -l < "$O/rc-solo.txt")"
