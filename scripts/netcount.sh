#!/usr/bin/env bash
# usage: netcount.sh <ref>  -> per-file count increases vs origin/master for text-rule patterns in gbrain-store
cd /code/garrytan/gbrain
R=$1
count() { git grep -c -E "$2" "$1" -- 'rust/crates/gbrain-store/**/*.rs' 2>/dev/null | sed "s#^$1:##"; }
for pat in '\.trim\(\)' '\.to_lowercase\(\)' 'is_whitespace' '#!?\[(cfg_attr\(.*)?allow\(' ; do
  join -a2 -e0 -o 0,1.2,2.2 -t: <(count origin/master "$pat" | sort) <(count "$R" "$pat" | sort) | awk -F: -v p="$pat" '$3>$2 {print "  " p "  " $1 "  master=" $2 " ref=" $3}'
done
