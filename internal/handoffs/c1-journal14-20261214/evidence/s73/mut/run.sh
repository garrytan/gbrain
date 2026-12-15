set -u
export PATH=$HOME/.bun/bin:$PATH
W=/var/tmp/j14/wt-mut73; E=/var/tmp/j14/ev/s73/mut; T=test/engine-parity/c1-timeline-forget-source-reads.test.ts; M=/code/garrytan/gbrain
cd $W
summ(){ echo "== $1"; grep -E "^\(fail\)|^ [0-9]+ (pass|fail)" "$2" | sort -u; }
run(){ ROOTDIR=$W bash /var/tmp/j14/ev/s10b/run1.sh $T $E/$1.txt >/dev/null; summ $1 $E/$1.txt; }
cp $M/$T $T
# red first: base src (9fa17d0198) + final test. Base src is also mutant M788-revert (raw UPDATE restored).
run red-first
cp $M/src/core/persistence/canonical-projections.ts src/core/persistence/canonical-projections.ts
run green-wt
# negative control red
cp $T $E/T.bak; sed -i "s#if (caller?.includes('/src/core/persistence/'))#if (caller?.includes('/src/core/nowhere/'))#" $T; grep -c nowhere $T; run ctl-red; cp $E/T.bak $T
# filter without the pipelined pass-over (shows what the -72 filter missed)
sed -i "s# \&\& !line.includes('/src/core/page-state/transactions.ts:')##" $T; grep -c "page-state/transactions" $T; git -C $W show HEAD:src/core/persistence/canonical-projections.ts > src/core/persistence/canonical-projections.ts; run nopass-base; cp $M/src/core/persistence/canonical-projections.ts src/core/persistence/canonical-projections.ts; cp $E/T.bak $T
# M788-skip: the call never clears
python3 - <<'P'
p='src/core/persistence/canonical-projections.ts'; t=open(p).read()
a="const clearChangedResolutions = () => projectedTakes.length ? tx.clearChangedTakeResolutions(id, claims) : Promise.resolve();"
assert a in t; open(p,'w').write(t.replace(a,"const clearChangedResolutions = () => Promise.resolve();"))
P
run M788-skip; cp $M/src/core/persistence/canonical-projections.ts src/core/persistence/canonical-projections.ts
# M788-nodistinct: the SQL engines' member drops the claim-distinct condition
python3 - <<'P'
p='src/core/engine-sql/fence-projection.ts'; t=open(p).read()
a=" AND k.claim IS DISTINCT FROM n.claim"
assert t.count(a)==1; open(p,'w').write(t.replace(a,""))
P
run M788-nodistinct; git checkout -- src/core/engine-sql/fence-projection.ts
# the -72 mutants under the current filter
for f in semantic-pages memory-mutations; do cp $M/src/core/persistence/$f.ts src/core/persistence/$f.ts; done
sed -e "s#/var/tmp/j14/wt-mut'#/var/tmp/j14/wt-mut73'#" -e "s#/var/tmp/j14/ev/s72/mut/#/var/tmp/j14/ev/s73/mut/#" /var/tmp/j14/ev/s72/mut/run.py > $E/run72.py
python3 $E/run72.py M84 M521 M708 M694 > $E/m72.txt 2>&1; cat $E/m72.txt
git -C $W status --short
echo done
