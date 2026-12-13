import re,json,pathlib
root=pathlib.Path('/code/garrytan/gbrain'); native={}; napi={}; adapters={}
def camel(s):
 p=s.split('_');return p[0]+''.join(x[:1].upper()+x[1:] for x in p[1:])
for folder,out in [('rust/crates/gbrain-store/src',native),('rust/crates/gbrain-napi/src',napi)]:
 for f in (root/folder).rglob('*.rs'):
  lines=f.read_text().splitlines()
  for i,l in enumerate(lines):
   m=re.search(r'pub fn ([a-z][a-z_0-9]+)',l)
   if m:out.setdefault(camel(m[1]),[]).append(f'{f.relative_to(root)}:{i+1}')
for f in (root/'src/core/rust-engine/store-members').glob('*.ts'):
 for i,l in enumerate(f.read_text().splitlines()):
  m=re.search(r'^export (?:const|async function|function) (\w+)',l)
  if m:adapters.setdefault(m[1],[]).append(f'{f.relative_to(root)}:{i+1}')
json.dump(dict(native=native,napi=napi,adapters=adapters),open('/var/tmp/c1/054/native-map.json','w'),indent=2)
q=json.load(open('/var/tmp/c1/054/query-matches.json'))
for s in q:
 pick=s['picks'][0]; users=[u['name'] for u in pick['users']]; nn=[u for u in users if u in native]; aa=[u for u in users if u in adapters]
 print(s['id'],'native:',','.join(nn),'adapter:',','.join(aa),'query:',re.sub(r'\s+',' ',s['query'])[:210])
