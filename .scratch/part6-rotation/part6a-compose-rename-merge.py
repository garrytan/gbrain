# Historical scratch tool; read before use. Some hard-coded old worktree paths require replacement. Never rerun blindly.
import subprocess,json
from pathlib import Path
cut='188dfb338f9366857a5db3a6c227332d9f0b3514'
files=subprocess.check_output(['git','diff','--name-only','--diff-filter=U'],text=True).splitlines()
cutfiles={'src/core/engine-sql/sources-producers6a.ts','src/core/rust-engine/store-members/cli-sources-producers6a.ts','test/engine-parity/part6-sources-proof.test.ts'}
for f in files:
 ref=cut if f in cutfiles else 'HEAD'
 subprocess.run(['git','ls-tree',ref,'--',f],stdout=subprocess.DEVNULL,check=True)
 Path(f).write_bytes(subprocess.check_output(['git','show',ref+':'+f]))
p=Path('src/core/engine-members/part6a-producers.ts');s=p.read_text().replace('export interface Part6aProducers {','export interface Part6aProducers {\n  renameSource(sourceId: string, name: string): Promise<boolean>;');p.write_text(s)
p=Path('src/core/pglite-engine.ts');s=p.read_text();i=s.index('advanceSourceCommit(sourceId:');s=s[:i]+'renameSource(sourceId: string, name: string) { return sourcesImpl.renameSource(this.engineSql, sourceId, name); }\n'+s[i:];p.write_text(s)
p=Path('src/core/postgres-engine/facade-members.ts');s=p.read_text();i=s.index('advanceSourceCommit(sourceId:');s=s[:i]+'renameSource(sourceId: string, name: string) { return sourcesImpl.renameSource(this.autocommitSql, sourceId, name); }\n'+s[i:];p.write_text(s)
p=Path('src/core/rust-engine/members/content.ts');s=p.read_text().replace('export const CONTENT_MEMBERS = {',"export const CONTENT_MEMBERS = {\n  renameSource: 'sources',");p.write_text(s)
p=Path('src/core/rust-engine/store-members/index.ts');s=p.read_text()+"\nimport { renameSource as renameSource6a } from './cli-sources-producers6a.ts';\n";i=s.index('} as const');s=s[:i]+'renameSource: renameSource6a,\n'+s[i:];p.write_text(s)
p=Path('test/engine-parity/coverage.ts');s=p.read_text().replace('sources: [',"sources: ['renameSource', ",1);p.write_text(s)
p=Path('test/fixtures/goldens/sql-text/_classification.json');x=json.loads(p.read_text());y=json.loads(subprocess.check_output(['git','show',cut+':'+str(p)]));reason=y['golden']['members']['renameSource'];g=x['golden'];g['members']['renameSource']=reason;g['counts'][reason]=1;g['members']=dict(sorted(g['members'].items()));g['counts']=dict(sorted(g['counts'].items()));p.write_text(json.dumps(x,indent=2,ensure_ascii=False)+'\n')
subprocess.run(['git','add','--',*files,'src/core/postgres-engine/facade-members.ts'],check=True)
