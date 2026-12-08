from pathlib import Path
import subprocess,json,re
r=Path('/var/tmp/p164-recovery/cut-40');ref='06f9d7dd34110604330ad05a362389099c8eb298'
def old(f):
 assert subprocess.check_output(['git','ls-tree',ref,'--',f],cwd=r,text=True).strip();return subprocess.check_output(['git','show',ref+':'+f],cwd=r,text=True)
def rep(f,a,b):
 p=r/f;s=p.read_text();assert s.count(a)==1,(f,a);p.write_text(s.replace(a,b))
def decl(f,n):
 p=Path('/var/tmp/p164-recovery/ast-input.ts');p.write_text(old(f));return subprocess.check_output(['node','/var/tmp/p164-recovery/extract-decls.cjs',str(r/'node_modules/typescript'),str(p),json.dumps(n)],text=True)
name='advanceSyncCheckpoint'
f='src/core/engine-sql/sources.ts';p=r/f;p.write_text(p.read_text()+'\n'+decl(f,['SyncCheckpointAdvance','PINNED_SLUG_MODE_SQL','advanceSyncCheckpointFragment',name,'ADVANCE_SYNC_CHECKPOINT_SQL']))
f='src/core/rust-engine/store-members/sources.ts';p=r/f;p.write_text("import type { SyncCheckpointAdvance } from '../../engine-sql/sources.ts';\n"+p.read_text()+'\n'+decl(f,[name]))
f='src/core/engine.ts';line=next(l for l in old(f).splitlines() if re.match(r'  '+name+r'\(',l));rep(f,'  createVersion(',line+'\n  createVersion(');p=r/f;p.write_text("import type { SyncCheckpointAdvance } from './engine-sql/sources.ts';\n"+p.read_text())
for f in ['src/core/pglite-engine.ts','src/core/postgres-engine.ts']:
 line=next(l for l in old(f).splitlines() if re.match(r'  '+name+r'\(',l));rep(f,'  writerReleaseStore()',line+'\n  writerReleaseStore()')
f='src/core/rust-engine/members/pages.ts';line=next(l for l in old(f).splitlines() if re.match(r'  '+name+':',l));rep(f,'export const PAGES_MEMBERS = {','export const PAGES_MEMBERS = {\n'+line)
a='export const WRITE_MEMBERS: ReadonlySet<string> = new Set([';rep('src/core/rust-engine/member-access.ts',a,a+"\n  'advanceSyncCheckpoint',")
a='export const OWNER_IPC_CONFIRMING_READS: Readonly<Record<string, string>> = {';rep('src/core/rust-engine/owner-ipc/confirming-reads.ts',a,a+"\n  advanceSyncCheckpoint: 'getSource for the same source before another attempt',")
a='export const FAMILIES: Record<string, readonly string[]> = {';rep('test/engine-parity/coverage.ts',a,a+"\n  source_checkpoint_direct: ['advanceSyncCheckpoint'],")
p=r/'test/postgres-unit-arms.txt';ls=p.read_text().splitlines();new='test/engine-parity/source-checkpoint-direct.test.ts';idx=next(i for i,l in enumerate(ls) if l.startswith('test/') and l>new);ls.insert(idx,new);p.write_text('\n'.join(ls)+'\n')
(r/'changelog.d/part5-master-cut-40.md').write_text('Rust brains expose incarnation-fenced sync checkpoint advancement with pinned slug-mode checks through a typed engine member.\n')
