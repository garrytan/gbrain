#!/bin/bash
W=/code/garrytan/gbrain-part9; O=/var/tmp/p9/b2f; A=/var/tmp/p9/addon-d1.node; cd $W
bash /var/tmp/p9/gates.sh $W $O/gates > /dev/null 2>&1; cat $O/gates/gates.tsv
rm -f $O/sw.*; split -n r/2 -d $O/list.txt $O/sw.
bash /var/tmp/p9/run-sweep.sh $W $A postgresql://postgres:postgres@127.0.0.1:5452/gbrain_test_s0 $O/sw.00 $O/sweep0 &
bash /var/tmp/p9/run-sweep.sh $W $A postgresql://postgres:postgres@127.0.0.1:5453/gbrain_test_s0 $O/sw.01 $O/sweep1 &
wait
cat $O/sweep*/summary.tsv > $O/sweep-summary.tsv; awk -F'\t' '$2!=0' $O/sweep-summary.tsv; echo "sweep files: $(wc -l < $O/sweep-summary.tsv) red: $(awk -F'\t' '$2!=0' $O/sweep-summary.tsv | wc -l)"
bash /var/tmp/p9/textrules.sh $W
node rust/scripts/check-store-boundaries.mjs --edges > $O/edges.tsv
awk '/^## Appendix A:/{a=1} a' docs/designs/RUST_STORE_CRATE_BOUNDARIES.md | grep -cE '^\| `[^`]+` \| `[^`]+` \| [^|]+ \|  \|'
