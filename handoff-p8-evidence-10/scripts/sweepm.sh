#!/bin/bash
# usage: sweepm.sh <list> <workers>: run each file alone on master 60489e6678 (wt-master), PGLite only
O=/var/tmp/p8/logs/stubfix/sweep-master; L=$1; W=$2
cd /var/tmp/p8/wt-master || exit 2
grep -vxF -f <(awk '{print $2}' "$O/rc.txt" 2>/dev/null) "$L" | while read f; do [ -f "$f" ] && echo "$f"; done | xargs -r -P "$W" -I{} bash -c 'f={}; o='"$O"'/$(echo $f | tr / _).log; env -u DATABASE_URL timeout 300 bun test --timeout=60000 "./$f" > "$o" 2>&1; echo "$? $f"' >> "$O/rc.txt"
echo "done $(wc -l < "$O/rc.txt")"
