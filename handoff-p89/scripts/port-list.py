#!/usr/bin/env python3
"""3-way port of a file list. usage: port-list.py <worktree> <base> <theirs> <listfile> [--dry]"""
import subprocess,sys,os
wt,BASE,HEAD,lst=sys.argv[1:5]; dry='--dry' in sys.argv
def show(ref,p):
    r=subprocess.run(['git','-C',wt,'show',f'{ref}:{p}'],capture_output=True)
    return r.stdout if r.returncode==0 else None
tmp='/var/tmp/p89/merge-tmp'; os.makedirs(tmp,exist_ok=True)
for f in open(lst).read().split():
    base=show(BASE,f); theirs=show(HEAD,f); path=os.path.join(wt,f)
    ours=open(path,'rb').read() if os.path.exists(path) else None
    if theirs is None:
        if ours is None: print('absent',f)
        elif base is not None and ours==base:
            if not dry: os.remove(path)
            print('deleted',f)
        elif base is None: print('keep-master(donor-lacks)',f)
        else: print('conflict(del-vs-mod)',f)
        continue
    if ours==theirs: print('same',f); continue
    if ours is None:
        if base is None or True:
            if not dry:
                os.makedirs(os.path.dirname(path) or '.',exist_ok=True); open(path,'wb').write(theirs)
            print('new' if base is None else 'new(master-lacks)',f); continue
    if base is None: base=b''
    t=[f'{tmp}/o',f'{tmp}/b',f'{tmp}/t']
    for p,c in zip(t,(ours,base,theirs)): open(p,'wb').write(c)
    r=subprocess.run(['git','merge-file','-p','-L','master','-L','donor-base','-L','donor',*t],capture_output=True)
    if not dry: open(path,'wb').write(r.stdout)
    print('clean' if r.returncode==0 else f'conflict({r.returncode})',f)
