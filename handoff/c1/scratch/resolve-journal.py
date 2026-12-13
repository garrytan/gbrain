from pathlib import Path
import re
files=Path('/var/tmp/c1/stack-journal-conflicts.txt').read_text().splitlines()
for f in files:
 if not (f.startswith('src/core/') or f.startswith('test/part') or f=='test/postgres-unit-arms.txt'): continue
 s=Path(f).read_text()
 def resolve(m):
  a,b=m.group(1),m.group(2)
  if f.endswith('engine-members/persistence.ts'): return a
  if f.endswith('page-batch.ts'): return a
  if f.endswith('member-access.ts'):
   if 'readGitHoldRow' in a:return a
   if 'listFactProvenance' in a:return b.replace("'listRestatedPrivateCopies',", "'listRestatedPrivateCopies', 'listFactProvenance',")
   return a+b
  if f.endswith('confirming-reads.ts'):return a
  if f.endswith('facts-trust-reads.ts'):
   return b+"import { checkPgIntegers } from './pg-integer.ts';\n"
  if f.endswith('write-misc.ts'):
   return b.replace('import { storeCall,','import { lockingReadCheck, storeCall,')
  if f.endswith('part5-rule409-surface-absence.test.ts'):
   return a.replace('...RANK_IDENTITY_ALLOWED]', '...RANK_IDENTITY_ALLOWED, ...C1_JOURNAL_ALLOWED]')
  if f.endswith('part7-exact21-caller-output-capture.test.ts'):return a
  if f.endswith('postgres-unit-arms.txt'):return a+b
  raise Exception(f)
 s=re.sub(r'^<<<<<<<[^\n]*\n(.*?)^=======\n(.*?)^>>>>>>>[^\n]*\n',resolve,s,flags=re.M|re.S)
 if f=='test/postgres-unit-arms.txt':s='\n'.join(sorted(set(s.splitlines())))+'\n'
 assert '<<<<<<<' not in s
 Path(f).write_text(s)
