#!/bin/bash
W=/code/garrytan/gbrain-part9; O=/var/tmp/p9/m8; cd $W
bun run rust:build > $O/build.log 2>&1; echo build=$?
cp rust/target/addon/gbrain_engine.linux-x64-glibc.node /var/tmp/p9/addon-m8.node && echo copied
(cd rust && cargo fmt --all --check > $O/fmt.log 2>&1; echo fmt=$?; cargo clippy --workspace --all-targets -- -D warnings > $O/clippy.log 2>&1; echo clippy=$?; cargo test -p gbrain-napi --lib > $O/napi.log 2>&1; echo napi=$?; grep 'test result' $O/napi.log)
bash /var/tmp/p9/gates.sh $W $O/gates > /dev/null 2>&1; cat $O/gates/gates.tsv
cd /var/tmp/p9 && rm -f m8/sw.* && split -n r/4 -d sw9.txt m8/sw.
i=0; for p in 5452 5453 5454 5455; do bash /var/tmp/p9/run-sweep.sh $W /var/tmp/p9/addon-m8.node postgresql://postgres:postgres@127.0.0.1:$p/gbrain_test_s0 /var/tmp/p9/m8/sw.0$i /var/tmp/p9/m8/sweep$i & i=$((i+1)); done; wait
cat $O/sweep*/summary.tsv > $O/sweep-summary.tsv; awk -F'\t' '$2!=0' $O/sweep-summary.tsv; echo "sweep files: $(wc -l < $O/sweep-summary.tsv) red: $(awk -F'\t' '$2!=0' $O/sweep-summary.tsv | wc -l)"
cd $W && bash scripts/ci-census-tests.sh --run > $O/ci-census.log 2>&1; echo census=$?; tail -5 $O/ci-census.log
