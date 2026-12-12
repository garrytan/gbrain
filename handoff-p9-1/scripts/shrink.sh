#!/bin/bash
# shrink.sh <worktree> : revert ported files that fail typecheck until tsc is clean (max 8 rounds)
cd "$1" || exit 2
L=/var/tmp/p9/logs/shrink; mkdir -p "$L"
for round in 1 2 3 4 5 6 7 8; do
  flock /var/tmp/p9/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck > "$L/tsc$round.log" 2>&1
  rc=$?
  n=$(grep -c "error TS" "$L/tsc$round.log")
  echo "round $round rc=$rc errors=$n"
  [ "$rc" = 0 ] && exit 0
  grep -E "^[a-zA-Z].*\([0-9]+,[0-9]+\): error" "$L/tsc$round.log" | sed -E 's/\(.*//' | sort -u > "$L/err$round.txt"
  [ -s "$L/err$round.txt" ] || { echo "no file errors"; exit 1; }
  while read f; do
    if git cat-file -e "HEAD:$f" 2>/dev/null; then
      if git diff --quiet HEAD -- "$f"; then echo "UNPORTED-ERR $f"; continue; fi
      git checkout -q HEAD -- "$f"; echo "revert $f" >> /var/tmp/p9/reverted94.txt
    else
      rm -f "$f"; echo "drop $f" >> /var/tmp/p9/reverted94.txt
    fi
  done < "$L/err$round.txt"
done
exit 1
