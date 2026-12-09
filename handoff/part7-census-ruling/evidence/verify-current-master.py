import subprocess,os,json
from pathlib import Path
root=Path('/code/garrytan/gbrain-part7-withdrawals')
os.chdir(root)
bs=['vorflux/part7-1-facts','vorflux/part7-2-facts','vorflux/part7-3-purge','vorflux/part7-4-repair','vorflux/part7-5-repair']
suites=[['facts','facts_doctor','facts_quoted'],['facts_entity_dated','facts_doctor'],['facts_entity_dated','facts_doctor','facts_purge','facts_purge_ledger'],['facts_entity_dated','facts_doctor','facts_repair','repair_scans'],['facts_entity_dated','facts_doctor','facts_repair','repair_scans']]
results=[]
env=os.environ.copy();env['CARGO_TARGET_DIR']='/var/tmp/cargo-part7-withdrawals'
for n,(b,tests) in enumerate(zip(bs,suites),71):
 subprocess.run(['git','switch',b],check=True)
 h=subprocess.check_output(['git','rev-parse','--verify','HEAD'],text=True).strip()
 r={'cut':n,'branch':b,'head':h}
 for label,cmd in [('build',['cargo','build','--release','-p','gbrain-napi']),('tests',['cargo','test','-p','gbrain-store',*sum((['--test',t] for t in tests),[])])]:
  with open(f'/var/tmp/p7-census-{n}-{label}.log','w') as f: p=subprocess.run(cmd,cwd='rust',env=env,stdout=f,stderr=subprocess.STDOUT)
  r[label]=p.returncode
  print(n,h,label,p.returncode,flush=True)
 results.append(r)
 Path('/code/.plans/part7-preserved-evidence/current-master-results.json').write_text(json.dumps(results,indent=2))
