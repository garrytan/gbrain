from pathlib import Path
import json, os, subprocess, sys
root=sys.argv[1]
base=Path('/var/tmp/c1/057/combined')
env={
 'PATH':os.environ['PATH'], 'HOME':str(base/'home'), 'TMPDIR':'/var/tmp', 'TZ':'UTC',
 'GBRAIN_RUST_ENGINE_ADDON':'/var/tmp/addons/c1-merge-dfa5.node',
 'GBRAIN_SELF_UPGRADE_MODE':'off','GBRAIN_SKIP_STARTUP_HOOKS':'1','GBRAIN_SWEEP':'0',
 'GBRAIN_NO_ONBOARD_NUDGE':'1','GBRAIN_INIT_SKIP_EMBED_CHECK':'1',
}
steps=[('init',['init','--rust','--no-embedding','--non-interactive','--json']),('doctor',['doctor','--json'])]
summary=[]
for label,args in steps:
    try:
        r=subprocess.run(['bun','--no-env-file','run',root+'/src/cli.ts',*args],env=env,cwd=base/'cwd',capture_output=True,timeout=180)
        timeout=False
    except subprocess.TimeoutExpired as e:
        r=e; timeout=True
    stdout=bytes(r.stdout or b''); stderr=bytes(r.stderr or b'')
    (base/'raw'/f'rust-{label}.stdout').write_bytes(stdout)
    (base/'raw'/f'rust-{label}.stderr').write_bytes(stderr)
    summary.append({'step':label,'command':args,'rc':None if timeout else r.returncode,'timeout':timeout,'stdout_bytes':len(stdout),'stderr_bytes':len(stderr)})
    if timeout or r.returncode != 0:
        break
(base/'summary.json').write_text(json.dumps(summary, indent=2)+'\n')
print(json.dumps(summary))
