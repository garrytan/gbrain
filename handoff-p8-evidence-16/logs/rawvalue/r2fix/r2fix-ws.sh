#!/bin/bash
set -u
D=/var/tmp/p8/logs/rawvalue/r2fix
C="env CARGO_TARGET_DIR=/var/tmp/p8/wt-raw/rust/target CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_PROFILE_TEST_DEBUG=line-tables-only CARGO_INCREMENTAL=0"
while pgrep -f b3clippy-gates.sh >/dev/null; do sleep 10; done
cd /var/tmp/p8/wt-r2fix && echo "final at $(git rev-parse --short HEAD)"
(flock /var/tmp/p8/cargo.lock $C bash -c 'cargo clean -p gbrain-store -p gbrain-napi -p gbrain-sim; cargo test --manifest-path rust/Cargo.toml --locked --no-fail-fast -- --format=pretty --color=never') > $D/workspace-final-nff.log 2>&1; echo "workspace-final-nff rc=$?"
cd /var/tmp/p8/wt-r2fix-red && echo "base at $(git rev-parse --short HEAD) $(git status --short | grep -v node_modules | wc -l) dirty"
(flock /var/tmp/p8/cargo.lock $C bash -c 'cargo clean -p gbrain-store -p gbrain-napi -p gbrain-sim; cargo test --manifest-path rust/Cargo.toml --locked --no-fail-fast -- --format=pretty --color=never') > $D/workspace-base-26563e-nff.log 2>&1; echo "workspace-base-nff rc=$?"
for f in workspace-final-nff workspace-base-26563e-nff; do
  awk '/^ *Running /{bin=$NF; gsub(/[()]/,"",bin); n=split(bin,a,"/"); bin=a[n]; sub(/-[0-9a-f]+$/,"",bin)} match($0,/^test (.*) \.\.\. (ok|FAILED|ignored)/){line=$0; sub(/^test /,"",line); st=line; sub(/.* \.\.\. /,"",st); sub(/ .*/,"",st); sub(/,.*/,"",st); sub(/ \.\.\. .*/,"",line); print bin"::"line"\t"st}' $D/$f.log | sort > $D/$f.results.tsv
  echo "$f: $(wc -l < $D/$f.results.tsv) tests, $(grep -c 'FAILED$' $D/$f.results.tsv) failed, $(grep -c 'ignored$' $D/$f.results.tsv) ignored"
done
join -t$'\t' -a1 -a2 -e MISSING -o 0,1.2,2.2 $D/workspace-base-26563e-nff.results.tsv $D/workspace-final-nff.results.tsv | awk -F'\t' '$2!=$3' > $D/workspace-changed.tsv
echo "changed:"; cat $D/workspace-changed.tsv
echo "failed in final:"; grep 'FAILED$' $D/workspace-final-nff.results.tsv
echo ALL-DONE
