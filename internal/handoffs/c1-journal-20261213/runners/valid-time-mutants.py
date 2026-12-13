from pathlib import Path
import subprocess,os,json
root=Path('/var/tmp/c1/valid-time-mutants');p=root/'src/core/persistence/valid-time-advisory.ts';s=p.read_text();env=os.environ.copy();env.update(TMPDIR='/var/tmp',DATABASE_URL='postgres://postgres@127.0.0.1:55432/gbrain_test',GBRAIN_TEST_ALLOW_DATABASE_URL='1',GBRAIN_TEST_BACKENDS='pglite,postgres',GBRAIN_TEST_RUST_ARM='1',GBRAIN_TEST_RUST_ENGINE_ADDON='/var/tmp/addons/c1-valid-time-final.node')
changes={
'revert':s.replace('    const after = await tx.readValidTimeAdvisoryRow(row.source_id, row.slug);',"    const [after] = await tx.executeRaw<BodyRow>(`SELECT frontmatter, compiled_truth, timeline, body_storage, content_hash FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`, [row.source_id, row.slug]);"),
'noop-read':s.replace('    if (prepared.noop) return outcome;', '    if (prepared.noop) await tx.readValidTimeAdvisoryRow(row.source_id, row.slug);\n    if (prepared.noop) return outcome;'),
'read-before-apply':s.replace('    const outcome = await apply(tx, preimage);', '    const early = await tx.readValidTimeAdvisoryRow(row.source_id, row.slug);\n    const outcome = await apply(tx, preimage);').replace('const after = await tx.readValidTimeAdvisoryRow(row.source_id, row.slug);','const after = early;'),
'segmented-hash':s.replace("`s:${p.content_hash ?? ''}`", "`s:ignored`"),
}
results=[]
try:
 for name,changed in changes.items():
  p.write_text(changed)
  with open(f'/var/tmp/c1/valid-time-mutant-{name}.log','w') as f:r=subprocess.run(['bun','test','test/engine-parity/c1-valid-time-advisory.test.ts'],cwd=root,env=env,stdout=f,stderr=subprocess.STDOUT)
  results.append({'name':name,'rc':r.returncode});print(name,r.returncode,flush=True);assert r.returncode!=0
finally:p.write_text(s)
Path('/var/tmp/c1/valid-time-mutants.json').write_text(json.dumps(results))
