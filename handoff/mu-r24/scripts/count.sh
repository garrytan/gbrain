#!/bin/bash
# hand-copied text-rule count in gbrain-store: lines matching the rule patterns, per file and total
cd /code/wt/rust/rust/crates/gbrain-store/src
PAT='str::trim|\.trim\(\)|trim_matches|to_lowercase|to_uppercase|is_whitespace'
total=$(grep -rE "$PAT" . --include=*.rs | wc -l)
echo "total $total"
for f in "$@"; do echo "$f $(grep -cE "$PAT" $f)"; done
