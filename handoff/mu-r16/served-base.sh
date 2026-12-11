#!/usr/bin/env bash
# Run the 7 red served files at base on the env route and compare fail names with head.
ADDON=/code/garrytan/gbrain/rust/target/addon/gbrain_engine.linux-x64-glibc.node
M=/var/tmp/mu16/served-red.tsv
printf 'file\tlane\n' > $M
for f in collate-persistence-b credential-grant-writes remote-links served-remote-oauth-principal served-remote-skills-catalog served-remote-write-requests unbound-claim; do
  printf 'test/engine-parity/%s.test.ts\tserved\n' $f >> $M
done
rm -rf /var/tmp/mu16/served-base-env; mkdir -p /var/tmp/mu16/served-base-env
cd /var/tmp/wt-mu16
env GBRAIN_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ENGINE_ADDON=$ADDON GBRAIN_TEST_RUST_ADDON_REQUIRED=1 RUST_SERVED_SET_MANIFEST=$M RUST_SERVED_SET_LOG_DIR=/var/tmp/mu16/served-base-env TMPDIR=/var/tmp scripts/run-rust-served-set.sh env > /var/tmp/mu16/served-base-env.out 2>&1
echo "base env rc=$? $(tail -1 /var/tmp/mu16/served-base-env.out)"
for l in /var/tmp/mu16/served-base-env/*.log; do
  n=$(basename $l)
  b=$(grep '^(fail)' $l | sed 's/ \[[0-9.]*ms\]//' | sort -u | md5sum | cut -c1-8)
  h=$(grep '^(fail)' /var/tmp/mu16/served-env/$n | sed 's/ \[[0-9.]*ms\]//' | sort -u | md5sum | cut -c1-8)
  echo "$n base=$b head=$h $( [ "$b" = "$h" ] && echo SAME || echo DIFF)"
done
echo SBDONE
