#!/bin/bash
W=/code/garrytan/gbrain-part9; O=/var/tmp/p9/b3g; A=/var/tmp/p9/addon-m9.node; cd $W
bash /var/tmp/p9/gates.sh $W $O/gates > /dev/null 2>&1; cat $O/gates/gates.tsv
mkdir -p $O/arm3
while read -r f; do n=$(echo $f | tr / _)
  timeout 900 bun test --timeout=120000 $f > $O/arm3/pglite-$n.log 2>&1; echo "pglite $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $O/arm3/pglite-$n.log | tr -s ' \n' ' ')"
  DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5452/gbrain_test_s1 GBRAIN_TEST_ALLOW_DATABASE_URL=1 PART5_RULE409_REACHABLE_PRODUCT=1 timeout 900 bun test --timeout=120000 $f > $O/arm3/pg-$n.log 2>&1; echo "postgres $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $O/arm3/pg-$n.log | tr -s ' \n' ' ')"
  GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_REQUIRE_RUST_ADDON=1 GBRAIN_TEST_RUST_ENGINE_ADDON=$A GBRAIN_RUST_ENGINE_ADDON=$A timeout 900 bun test --timeout=120000 $f > $O/arm3/rust-$n.log 2>&1; echo "rust $f rc=$? $(grep -E '^ *[0-9]+ (pass|fail)' $O/arm3/rust-$n.log | tr -s ' \n' ' ')"
done < $O/arm3.txt
rm -f $O/sw.*; split -n r/2 -d $O/list.txt $O/sw.
bash /var/tmp/p9/run-sweep.sh $W $A postgresql://postgres:postgres@127.0.0.1:5452/gbrain_test_s0 $O/sw.00 $O/sweep0 &
bash /var/tmp/p9/run-sweep.sh $W $A postgresql://postgres:postgres@127.0.0.1:5453/gbrain_test_s0 $O/sw.01 $O/sweep1 &
wait
cat $O/sweep*/summary.tsv > $O/sweep-summary.tsv; awk -F'\t' '$2!=0' $O/sweep-summary.tsv; echo "sweep files: $(wc -l < $O/sweep-summary.tsv) red: $(awk -F'\t' '$2!=0' $O/sweep-summary.tsv | wc -l)"
bash scripts/ci-census-tests.sh --run > $O/ci-census.log 2>&1; echo census=$?; tail -6 $O/ci-census.log; grep -E '^\(fail\)' $O/ci-census.log | sort -u > $O/census-fails.txt; wc -l < $O/census-fails.txt
bash /var/tmp/p9/textrules.sh $W
node rust/scripts/check-store-boundaries.mjs --edges > $O/edges.tsv
awk '/^## Appendix A:/{a=1} a' docs/designs/RUST_STORE_CRATE_BOUNDARIES.md | grep -cE '^\| `[^`]+` \| `[^`]+` \| [^|]+ \|  \|'
