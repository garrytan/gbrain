import sys,subprocess,os,tempfile
wt,BASE,THEIRS,lst=sys.argv[1:5]
def show(r,f):
    p=subprocess.run(['git','show',f'{r}:{f}'],cwd=wt,capture_output=True)
    return p.stdout if p.returncode==0 else None
for f in open(lst).read().split():
    path=os.path.join(wt,f)
    ours=open(path,'rb').read() if os.path.exists(path) else None
    base=show(BASE,f); theirs=show(THEIRS,f)
    if theirs is None:
        print(('applied' if ours is None else 'pending-delete'),f); continue
    if ours is None: print('missing',f); continue
    if ours==theirs: print('applied',f); continue
    if base is None: print('differs-new',f); continue
    d=tempfile.mkdtemp(dir='/var/tmp/p9')
    for n,b in (('o',ours),('b',base),('t',theirs)): open(f'{d}/{n}','wb').write(b)
    r=subprocess.run(['git','merge-file','-p',f'{d}/o',f'{d}/b',f'{d}/t'],capture_output=True)
    if r.returncode==0 and r.stdout==ours: print('applied',f)
    elif r.returncode==0: print('pending-clean',f)
    else: print(f'pending-conflict',f)
    subprocess.run(['rm','-rf',d])
