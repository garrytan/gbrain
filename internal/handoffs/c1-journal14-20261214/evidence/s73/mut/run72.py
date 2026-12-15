import subprocess, shutil, os
W='/var/tmp/j14/wt-mut73'
M={
 'M84': ('src/core/persistence/semantic-pages.ts',
   "const source = await engine.readSourceWriteRow(row.source_id);",
   "const [source] = await engine.executeRaw<{ kind: string | null }>(\"SELECT config->>'kind' AS kind FROM sources WHERE id=$1\", [row.source_id]);"),
 'M521': ('src/core/persistence/memory-mutations.ts',
   "const source = await ctx.engine.readSourceWriteRow(sourceId);",
   "const [source] = await ctx.engine.executeRaw<{ incarnation: string; archived: boolean; local_path: string | null; kind: string | null; role: string | null }>(\"SELECT incarnation,archived,local_path,config->>'kind' AS kind,config->>'role' AS role FROM sources WHERE id=$1\", [sourceId]);"),
 'M708': ('src/core/persistence/canonical-projections.ts',
   "const collisions = (db: BrainEngine, pageId: number) => db.matchTakeRows(pageId, JSON.parse(newTakes), FENCE_ROWS_MAX);",
   "const collisions = async (db: BrainEngine, pageId: number) => (await db.executeRaw<{ row_num: number }>(TAKE_COLLISIONS_SQL, [pageId, newTakes, FENCE_ROWS_MAX])).map(r => Number(r.row_num));"),
 'M694': ('src/core/persistence/canonical-projections.ts',
   "await engine.hasFenceAbsentHold(sourceId, TAKE_FENCE_KIND, fenceOwnerKey(slug));",
   "(await engine.executeRaw(`SELECT 1 FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND held_reason='fence_absent'`, [sourceId, TAKE_FENCE_KIND, fenceOwnerKey(slug)])).length > 0;"),
}
import sys
for name in sys.argv[1:]:
  f,a,b=M[name]; p=os.path.join(W,f); orig=open(p).read()
  if a not in orig: print(name,'ANCHOR MISSING'); continue
  t=orig.replace(a,b)
  if name=='M708' and 'TAKE_COLLISIONS_SQL }' not in t.split('\n')[0]:
    t="import { TAKE_COLLISIONS_SQL } from '../engine-sql/takes.ts';\n"+t
  open(p,'w').write(t)
  out=f'/var/tmp/j14/ev/s73/mut/{name}.txt'
  try:
    subprocess.run(['bash','/var/tmp/j14/ev/s10b/run1.sh','test/engine-parity/c1-timeline-forget-source-reads.test.ts',out],env={**os.environ,'ROOTDIR':W},cwd=W)
  finally:
    open(p,'w').write(orig)
  lines=[l for l in open(out) if l.startswith('(fail)') or l.strip().endswith(('pass','fail')) and l.startswith(' ')]
  print(name, ''.join(lines))
