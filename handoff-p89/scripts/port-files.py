#!/usr/bin/env python3
"""Port a cut's whole-owned files into a worktree by 3-way merge.
usage: port-files.py <worktree> <cut> [--only-prefix src/] [--dry]
base = donor part base (8.x: f78633e61e, 9.x: part 8 backup), theirs = donor head, ours = worktree file.
Prints one status line per file: clean|conflict|new|deleted-in-donor|same|ours-missing-base-missing.
"""
import json,subprocess,sys,os
wt,cut=sys.argv[1],sys.argv[2]
args=sys.argv[3:]
dry='--dry' in args
pref=None
if '--only-prefix' in args: pref=args[args.index('--only-prefix')+1]
D=json.load(open('/var/tmp/p89/cuts.json'))
BASE={'8':'f78633e61e03eea953cf1f5a18a020056e2a98cf','9':'914f9cfd1be2ee81ed331dbdb113391de4fc1679'}[cut[0]]
HEAD={'8':'914f9cfd1be2ee81ed331dbdb113391de4fc1679','9':'0f9a2f55e27b43f60a0ebead11e9d0c70ba9ecc3'}[cut[0]]
def show(ref,p):
    r=subprocess.run(['git','-C',wt,'show',f'{ref}:{p}'],capture_output=True)
    return r.stdout if r.returncode==0 else None
os.makedirs('/var/tmp/p89/merge-tmp',exist_ok=True)
for f,_,_ in D['files'][cut]:
    if pref and not f.startswith(pref): continue
    base=show(BASE,f); theirs=show(HEAD,f)
    path=os.path.join(wt,f)
    ours=open(path,'rb').read() if os.path.exists(path) else None
    if theirs is None:
        st='deleted-in-donor'
        if not dry and ours is not None and (base is None or ours==base): os.remove(path); st+=':removed'
        print(st,f); continue
    if ours==theirs: print('same',f); continue
    if ours is None:
        if not dry:
            os.makedirs(os.path.dirname(path) or '.',exist_ok=True); open(path,'wb').write(theirs)
        print('new' if base is None else 'new(ours-missing)',f); continue
    if base is None: base=b''
    t=[f'/var/tmp/p89/merge-tmp/{n}' for n in ('o','b','t')]
    for p,c in zip(t,(ours,base,theirs)): open(p,'wb').write(c)
    r=subprocess.run(['git','merge-file','-p','-L','master','-L','donor-base','-L','donor',t[0],t[1],t[2]],capture_output=True)
    if not dry: open(path,'wb').write(r.stdout)
    print('clean' if r.returncode==0 else f'conflict({r.returncode})',f)
