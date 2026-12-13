import json,re,collections,hashlib
from pathlib import Path
p=Path('/var/tmp/c1/054');root=Path('/code/garrytan/gbrain');pin='16960f75734f24195749ce864f87d55f2884d991';base=f'https://github.com/garrytan/gbrain/blob/{pin}/'
entries=[json.loads(l) for l in (p/'raw/rust-sync-inventory.entries.jsonl').read_text().splitlines()]
events=[json.loads(l) for l in (p/'raw/rust-sync-inventory.refusals.jsonl').read_text().splitlines()]
old=[json.loads(l) for l in (p/'raw/rust-inventory.refusals.jsonl').read_text().splitlines()]
cs=json.loads((p/'callsites.json').read_text());ex=json.loads((p/'exposure.json').read_text());native=json.loads((p/'native-map.json').read_text())
manual={}
for l in (p/'manual-map.tsv').read_text().splitlines():
 i,category,names,note=l.split('\t');manual[int(i)]={'category':category,'names':names.split(','),'note':note}
def payload(x):return {k:v for k,v in x.items() if k!='stack'}
assert list(map(payload,old))==list(map(payload,events))
assert len(entries)==192 and len(events)==210 and len(cs)==185
assert set(manual)==set(range(1,186))
assert [c['id'] for c in cs]==list(range(1,186))
assert collections.Counter(json.dumps(payload(r),sort_keys=True) for c in cs for r in c['refusals'])==collections.Counter(json.dumps(payload(r),sort_keys=True) for r in events)
byentry=collections.defaultdict(list)
for c in cs:
 for event in c['refusals']:byentry[event['entry']].append(c['id'])
refusing=[e for e in entries if e['refusals']]
assert len(refusing)==117 and {e['name'] for e in refusing}==set(byentry)
assert len([e for e in refusing if e.get('error')])==12
assert sum(e['refusals'] for e in refusing)==210
for e in refusing:assert e['refusals']==len(byentry[e['name']])
for row in manual.values():
 if row['category']=='A':
  for n in row['names']:assert n in ex['served'] and n in ex['read'],n
 if row['category']=='B':
  for n in row['names']:assert n not in ex['served'] and native['native'].get(n) and native['napi'].get(n),n

def esc(s):return str(s).replace('|','\\|').replace('\n',' ')
def loc(ref):
 path,line=ref.rsplit(':',1);assert (root/path).is_file(),ref;assert 0<int(line)<=len((root/path).read_text().splitlines()),ref
 return f'[{ref}]({base}{path}#L{line})'
def site(c):
 match=re.search(r'/code/garrytan/gbrain/([^():]+):(\d+):(\d+)',c['site']);assert match,c['site'];return f'{match[1]}:{match[2]}'
def clink(i):return f'[{i:03d}](#c{i:03d})'
extra={'schema_version':1,'timeline_history':1,'search_mode':1}
allok=[e for e in refusing if not e.get('error') and all(c['status']=='ok' for c in e['checks'])];assert len(allok)==6
out=[(p/'report-intro.md').read_text(),'\n### All 117 refusing registry entries\n\n','“Returned” means no refusal escaped the entry; it does not assert every inner refusal was harmless. Statuses are copied from the supplied outcome, not recomputed health. `+guard` is separate from the proxy event count.\n\n','| # | Registry entry | Tier | Proxy events / extra guard | Boundary | Categories / callsites | Exact returned check statuses |\n|---:|---|---|---:|---|---|---|\n']
for j,e in enumerate(refusing,1):
 ids=sorted(set(byentry[e['name']]));cats='/'.join(sorted({manual[i]['category'] for i in ids}));caught=e['refusals']-1 if e.get('error') else e['refusals']
 boundary='Propagated' if e.get('error') else ('Returned, all-ok mask' if e in allok else 'Returned / swallowed')
 if e.get('error') and caught:boundary+=f'; {caught} earlier swallowed'
 statuses='— (entry throws)' if e.get('error') else '; '.join(f"`{c['name']}`:{c['status']}" for c in e['checks'])
 n=str(e['refusals'])+(f" +{extra[e['name']]} guard" if e['name'] in extra else '')
 out.append(f"| {j} | `{e['name']}` | {e['tier']} | {n} | {boundary} | {cats}: {', '.join(clink(i) for i in ids)} | {esc(statuses)} |\n")
out.append('\n### All 185 first application callsites\n\nEach numbered block is one stable first application stack location, not one unique SQL text. Multiple SQL variants/child tables may share a location; event count and statement digest(s) preserve that distinction. The captured SQL itself remains in the authoritative JSONL. Digest is SHA-256 of UTF-8 statement text, with no parameter values; no query is run here.\n')
for c in cs:
 i=c['id'];row=manual[i];eventrows=c['refusals'];ens=list(dict.fromkeys(r['entry'] for r in eventrows));members=collections.Counter(r['member'] for r in eventrows)
 out.append(f"\n<a id=\"c{i:03d}\"></a>\n#### {i:03d} — {row['category']}: {', '.join('`'+n+'`' for n in row['names'])}\n\n")
 out.append(f"- Failing source: {loc(site(c))}.\n- Entry/entries: {', '.join('`'+n+'`' for n in ens)}; **{len(eventrows)} event(s)**; intercepted {', '.join(f'`{n}` ×{v}' for n,v in members.items())}.\n- Mapping: {row['note']}\n")
 for n in row['names']:
  if n in ex['served']:
   refs=native['adapters'].get(n,[]);out.append(f"- `{n}`: served; admission `READ`"+(('; adapter '+', '.join(loc(x) for x in refs[:2])) if refs else '; selected served export verified in exposure.json')+'.\n')
  elif native['native'].get(n):
   refs=native['native'][n];nap=native['napi'].get(n,[]);reg=ex['registered'].get(n)
   out.append(f"- `{n}`: **not served**; "+(f'registered `{reg}`; ' if reg else 'not registered; ')+('already admitted; ' if n in ex['read'] or n in ex['write'] or n in ex['self'] else 'not admitted; ')+ 'native '+', '.join(loc(x) for x in refs[:2])+(('; NAPI '+', '.join(loc(x) for x in nap[:2])) if nap else '; no same-name NAPI located')+'.\n')
 sigs=collections.Counter(r.get('sql') or ('member:'+r['member']) for r in eventrows)
 out.append('- Captured statement/member fingerprint(s): '+', '.join(f'`{hashlib.sha256(s.encode()).hexdigest()}` ×{n}' for s,n in sigs.items())+'.\n')
validation={'head':pin,'registry_entries':len(entries),'refusing_entries':len(refusing),'propagated_entries':sum(bool(e.get('error')) for e in refusing),'returned_refusing_entries':sum(not bool(e.get('error')) for e in refusing),'all_ok_mask_entries':[e['name'] for e in allok],'proxy_events':len(events),'observed_guard_occurrences':3,'observed_refusal_occurrences_both_channels':len(events)+3,'first_application_callsites':len(cs),'callsite_categories':dict(collections.Counter(v['category'] for v in manual.values())),'event_categories':dict(collections.Counter(manual[c['id']]['category'] for c in cs for r in c['refusals'])),'entries_by_declared_tier':dict(collections.Counter(e['tier'] for e in entries)),'refusing_entries_by_declared_tier':dict(collections.Counter(e['tier'] for e in refusing)),'sync_preserving_payloads_identical':True,'coverage_exact':True}
(p/'inventory-validation.json').write_text(json.dumps(validation,indent=2)+'\n')
out.append('\n## Completion and validation\n\nExact set/count validation passed: all 117 refusing entries, all IDs 001–185 once, all 210 captured payloads/multiplicities, 12 propagated exceptions, 105 returned refusing entries, six all-ok masks, declared-tier totals and synchronous-proxy comparison. A alternatives were checked as served **and READ-admitted**. Every B name was checked as unserved with real native and NAPI source locations. Guard conclusions distinguish direct recorded observations from unexecuted conditional paths. The machine-readable checks are in `/var/tmp/c1/054/inventory-validation.json`; native location scan and exposure snapshot are working evidence, not independent parity tests.\n\nNo repository source/tests were edited, no harness or test was rerun for mapping, and no owner-brain or external operation was performed. Final clean-tree/head verification is recorded alongside this report after generation.\n')
(p/'refusal-member-map.md').write_text(''.join(out))
print(json.dumps(validation,indent=2));print('report bytes',len(''.join(out).encode()),'lines',len(''.join(out).splitlines()))
