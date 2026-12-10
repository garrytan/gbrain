#!/bin/bash
# Runs the carbon r11 tests on PGLite and Postgres for each source variant; restores the fixed sources at the end.
cd /code/wt11321
PV=src/core/persistence/page-visibility.ts; RL=src/core/engine-sql/remote-links.ts
restore() { cp /var/tmp/gzv/pv.fixed.ts $PV; cp /var/tmp/gzv/rl.fixed.ts $RL; }
trap restore EXIT
run() { DATABASE_URL=postgres://postgres:x@127.0.0.1:5550/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1 timeout 600 bun test test/carbon-fixbatch.test.ts -t "carbon r11" > /var/tmp/gzv/$1.txt 2>&1; echo "== $1 rc=$?"; grep -E "^\((pass|fail)\)|^ [0-9]+ (pass|fail)" /var/tmp/gzv/$1.txt; }
for v in "$@"; do
  restore
  case $v in
    red) git show HEAD:$PV > $PV; git show HEAD:$RL > $RL;;
    green) ;;
    revert-gate) python3 -c "
p='$PV'; s=open(p).read(); a='return withoutCallerAccess(() => authorizePageVisibilityInner(engine, authority, page));'
assert s.count(a)==1; open(p,'w').write(s.replace(a,'return withCallerAccess({ privateReadableSources: [] }, () => authorizePageVisibilityInner(engine, authority, page));'))";;
    revert-render) git show HEAD:$RL > $RL;;
    revert-forreads) python3 -c "
p='$PV'; s=open(p).read(); a='withoutCallerAccess(() => withCallerAccess(access, () => privatePagesFilterForCaller(pageAlias)))'
assert s.count(a)==1; s=s.replace(a,'withCallerAccess(access, () => privatePagesFilterForCaller(pageAlias))')
b='  const access = {\n    identity, audience,'; assert s.count(b)==1; s=s.replace(b,'  const base = currentCallerAccess();\n  const access = {\n    ...base, identity, audience,'); open(p,'w').write(s)";;
  esac
  run $v
done
