#!/bin/bash
# Phase 1b: non-serial files in batches of 15 per bun process (3 workers); serial files one per process, one at a time.
# A batch with a non-zero exit gets every file rerun alone; only a file red alone counts.
T=$1; O=$2
cd "$T" || exit 2
mkdir -p "$O/b"
split -l 15 -d -a 4 "$O/todo-par.txt" "$O/b/batch-"
ls "$O"/b/batch-???? | xargs -P 3 -I{} bash -c 'b={}; env -u DATABASE_URL timeout 900 bun test --timeout=60000 $(sed "s|^|./|" $b) > $b.log 2>&1; echo "$? $b"' > "$O/batch-rc.txt"
awk '$1!=0{print $2}' "$O/batch-rc.txt" | xargs -r cat > "$O/rerun.txt"
cat "$O/todo-ser.txt" >> "$O/rerun.txt"
echo "batches non-zero: $(awk '$1!=0' "$O/batch-rc.txt" | wc -l); single reruns: $(wc -l < "$O/rerun.txt")"
while read -r f; do o=$O/$(echo $f | tr / _).log; env -u DATABASE_URL timeout 300 bun test --timeout=60000 "./$f" > "$o" 2>&1; echo "$? $f" >> "$O/rc.txt"; done < "$O/rerun.txt"
awk '$1!=0' "$O/rc.txt" | sort -k2 -u > "$O/red.txt"
echo "done: $(wc -l < "$O/red.txt") files red alone"
