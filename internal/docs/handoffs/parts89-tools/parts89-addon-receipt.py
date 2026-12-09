#!/usr/bin/python3
import hashlib,json,pathlib,subprocess,sys
repo=pathlib.Path(sys.argv[1]); root=repo/'rust'; addon=root/'target/addon/gbrain_engine.linux-x64-glibc.node'
files=[]
def collect(d):
 for p in sorted(d.iterdir()):
  if d==root and p.name in ['target','bench','smoke','scripts','.git']: continue
  if p.is_symlink() and p.is_dir(): raise RuntimeError('unexpected source directory symlink')
  if p.is_dir(): collect(p)
  elif p.name not in ['deny.toml','.gitignore'] and not p.name.endswith('.md'): files.append(p.relative_to(root).as_posix())
collect(root); h=hashlib.sha256()
for name in sorted(files):
 b=(root/name).read_bytes(); h.update(name.encode()+b'\0'+str(len(b)).encode()+b'\0'+b)
if '--digest-only' in sys.argv:
 print(h.hexdigest());raise SystemExit(0)
reported=subprocess.check_output(['node','-e','console.log(require(process.argv[1]).engineBuild)',str(addon)],text=True).strip()
receipt={'head':subprocess.check_output(['git','rev-parse','HEAD'],cwd=repo,text=True).strip(),'sourceDigest':h.hexdigest(),'engineBuild':reported,'addonSha256':hashlib.sha256(addon.read_bytes()).hexdigest(),'addon':str(addon)}
print(json.dumps(receipt,indent=2))
if reported!=h.hexdigest(): raise SystemExit('source digest mismatch')
