#!/bin/bash
# Resume: run unfinished batches (3 workers), then rerun every file of a non-zero batch plus serial files, one per process.
O=/var/tmp/p8/logs/stubfix/sweep-p8
cd /code/gbrain-p8 || exit 2
cat "$O/b-todo.txt" | xargs -P 3 -I{} bash -c 'b={}; env -u DATABASE_URL timeout 900 bun test --timeout=60000 $(sed "s|^|./|" $b) > $b.log 2>&1; echo "$? $b"' >> "$O/batch-rc.txt"
awk '$1!=0{print $2}' "$O/batch-rc.txt" | sort -u | xargs -r cat > "$O/rerun.txt"
cat "$O/todo-ser.txt" >> "$O/rerun.txt"
echo "batches non-zero: $(awk '$1!=0' "$O/batch-rc.txt" | wc -l); single reruns: $(wc -l < "$O/rerun.txt")"
