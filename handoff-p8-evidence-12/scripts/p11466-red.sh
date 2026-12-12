#!/bin/bash
# Revert-red and mutation proofs for the 11466 port. Each step mutates one file, runs, then restores it from a backup.
cd /var/tmp/p8/wt; L=/var/tmp/p8/logs/p11466/${RED_DIR:-red}; mkdir -p $L; B=/var/tmp/p8/p11466-bak; mkdir -p $B
A=/var/tmp/p8/addons/p8-11466.node
cnt(){ echo "$(grep -cE '^\(pass\)' $1)/$(grep -cE '^\(fail\)' $1)"; }
pg(){ D=gbrain_test_p8_p11466_${1//-/_}; docker exec p8-pg-pin psql -U postgres -qc "DROP DATABASE IF EXISTS $D" -c "CREATE DATABASE $D" >/dev/null; docker exec p8-pg-pin psql -U postgres -d $D -qc "CREATE EXTENSION IF NOT EXISTS vector" >/dev/null; echo postgresql://postgres:postgres@127.0.0.1:5442/$D; }
step(){ # name file python-mutation tests...
  n=$1 f=$2 py=$3; shift 3; cp $f $B/$n.bak
  python3 -c "$py" "$f"
  PGURL=$(pg $n) bash /var/tmp/p8/scripts/pt.sh $A $L/$n.log "$@" >/dev/null 2>&1; r=$?
  cp $B/$n.bak $f
  echo "$n rc=$r $(cnt $L/$n.log) $(grep -E '^\(fail\)' $L/$n.log | sed 's/ \[[0-9.]*ms\]//' | cut -c1-170 | sort -u | tr '\n' '|')"
  git diff --quiet HEAD -- $f || { git diff --stat HEAD -- $f; echo "NOT RESTORED $f"; }
}
P=test/engine-parity/exact-identity-copy-meta.test.ts; O=test/owner-identity.test.ts
# R1 revert-red: Rust member without includeCopyMeta (master's list)
step r1-member src/core/rust-engine/store-members/cli-reads-ops.ts "import sys;p=sys.argv[1];s=open(p).read();s=s.replace(\"'emailsOnly', 'includeCopyMeta', 'limit'\",\"'emailsOnly', 'limit'\",1);open(p,'w').write(s)" $P
# R2 revert-red: SQL statement without the copy columns
step r2-sql src/core/engine-sql/exact-identity.ts "import sys,subprocess;p=sys.argv[1];open(p,'w').write(subprocess.run(['git','show','829c63a036:'+p],capture_output=True,text=True).stdout)" $P $O
# R3 revert-red: owner.ts at 829c63a036 (no copy-page filter, cap 50)
step r3-owner src/core/identity/owner.ts "import sys,subprocess;p=sys.argv[1];open(p,'w').write(subprocess.run(['git','show','829c63a036:'+p],capture_output=True,text=True).stdout)" $O
# M1 semantic mutation: the copy filter keeps every candidate
step m1-filter src/core/identity/owner.ts "import sys;p=sys.argv[1];s=open(p).read();o='if (!truncated && own.length > 1) own = filterDeclaredCopyPages(own);';assert o in s;s=s.replace(o,'',1);open(p,'w').write(s)" $O
# M2 semantic mutation: no overflow guard (truncated ignored)
step m2-trunc src/core/identity/owner.ts "import sys;p=sys.argv[1];s=open(p).read();o='const truncated = candidates.length > CANDIDATE_CAP;';assert o in s;s=s.replace(o,'const truncated = false;',1);open(p,'w').write(s)" $O
# M3 semantic mutation: the cycle check is skipped
step m3-cycle src/core/identity/owner.ts "import sys;p=sys.argv[1];s=open(p).read();o='if (hasCycle(key(c))) return candidates;';assert o in s;s=s.replace(o,'void hasCycle;',1);open(p,'w').write(s)" $O
# M4 semantic mutation: the identity links are not read (non-canonical identity stub no longer skipped)
step m4-links src/core/identity/owner.ts "import sys;p=sys.argv[1];s=open(p).read();o='for (const l of parseIdentityLinks(row.identity_links)) {';assert o in s;s=s.replace(o,'for (const l of parseIdentityLinks(null)) {',1);open(p,'w').write(s)" $O
echo done
