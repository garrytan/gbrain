#!/bin/bash
# smoke-check.sh <tree> <smoke file or dir>... : write the given smokes into <tree>'s coverage test, run the smoke
# block in order and in reverse order (one seeded PGLite engine, with the ex-UNCALLED shape pins), typecheck the
# coverage file alone (at most 3 at once), then restore the file (from a copy taken first: a cut tree's file differs from master). Prints one result line; exit 0 = all green.
set -u
export PATH=$HOME/.bun/bin:$PATH TMPDIR=/var/tmp/trunk2/s8tmp; umask 022
C=/var/tmp/trunk2/r5/cutter; T=$1; shift
F=test/engine-surface-coverage.test.ts; O=$(mktemp -d /var/tmp/trunk2/smk/chk.XXXXXX)
cp "$T/$F" $O/orig.ts
restore() { cp $O/orig.ts "$T/$F"; rm -f "$T/tsconfig.smoke.json"; }
trap restore EXIT
res=""; rc=0
for ord in fwd rev; do
  restore
  bun $C/smoke-validate.ts "$T" "$@" $([ $ord = rev ] && echo --reverse) > $O/$ord.fill 2>&1 || { echo "FILLFAIL $(cat $O/$ord.fill)"; exit 1; }
  ( cd "$T" && timeout 900 bun test $F -t 'smoke|shape pin|kind' ) > $O/$ord.test 2>&1; r=$?
  p=$(grep -aoE '^ *[0-9]+ pass' $O/$ord.test | grep -oE '[0-9]+'); f=$(grep -aoE '^ *[0-9]+ fail' $O/$ord.test | grep -oE '[0-9]+')
  res="$res $ord=$r(${p:-0}p/${f:-0}f)"; [ $r = 0 ] || rc=1
done
printf '{ "extends": "./tsconfig.json", "include": ["src/**/*.d.ts", "test/**/*.d.ts", "scripts/**/*.d.ts"], "files": ["%s"] }\n' $F > "$T/tsconfig.smoke.json"
tscrun() { cd "$T" && node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit -p tsconfig.smoke.json; }
export -f tscrun; export T
while :; do
  for s in 1 2 3; do flock -n -E 200 /var/tmp/trunk2/smk/tsc.$s.lock bash -c tscrun > $O/tsc 2>&1; r=$?; [ $r != 200 ] && break 2; done
  sleep 5
done
n=$(grep -ac 'error TS' $O/tsc); res="$res tsc=$n"; [ "$n" = 0 ] || rc=1
echo "smoke-check:$res logs=$O"
[ $rc = 0 ] || { grep -aE '^\(fail\)|error:|error TS' $O/fwd.test $O/rev.test $O/tsc | head -40; }
exit $rc
