# Read-only textual reconstruction: never imports or executes repository code.
import subprocess,re,json,hashlib,itertools,sys
R='/code/garrytan/gbrain-part7-withdrawals'; P=sys.argv[1] if len(sys.argv)>1 else 'ae7abbd358eadbf028c2b5b3ca1e02b60a8f23c3'; M='72d115ef232ad86ee825659ed41d651aaa8a0645'
def show(p,ref=P): return subprocess.check_output(['git','-C',R,'show',ref+':'+p],text=True)
def templates(t): return re.findall(r'`((?:\\.|[^`\\])*)`',t)
def js(s): return s.replace('\\\\','\\').replace('\\`','`').replace('\\$','$')
def func_template(p,name,start=''):
 t=show(p); t=t[t.index('function '+name):]; return next(js(x) for x in templates(t) if not start or x.startswith(start))
J=lambda x:json.dumps(x,ensure_ascii=False,separators=(',',':'))
H=lambda x:hashlib.sha256(J(x).encode()).hexdigest()
text=show('test/purge-plan-sql-pin.test.ts'); olds={}
for k,v,params in re.findall(r'(s\d+): \{ text: ("(?:\\.|[^"\\])*"),\s*params: (\[.*?\]) \}',text): olds[k]={'text':json.loads(v),'params':json.loads(params)}
claim='Acme "raised" a Seed'; src='src-a'; fh='abcdef0123456789'; staging='00000000-0000-0000-0000-0000000000aa'
audit="(facts.source IN ('cli:extract-conversation-facts:terminal:v2','cli:extract-conversation-facts:non-extractable:v2','cli:extract-conversation-facts:terminal') AND facts.fact IN ('EXTRACTION_COMPLETE','EXTRACTION_NOT_APPLICABLE'))"
unbacked="COALESCE(strpos(facts.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page\n    WHERE unbacked_page.source_id = facts.source_id AND unbacked_page.slug = facts.entity_slug AND unbacked_page.deleted_at IS NULL), false)"
seq=[]; labels=[]
def add(t,p,l='pool',label=''):
 seq.append(dict(text=t,params=p,lane=l));labels.append(label)
def old(k):
 d=olds['s'+str(k)];add(d['text'],d['params'],label='OLD.s'+str(k))
old(0)
t=func_template('src/core/engine-sql/facts-purge.ts','planFactPurgeIds');i=iter(range(1,20));t=re.sub(r'\$\{(sourceId|visibility|factHash|subject)\}',lambda m:'$'+str(next(i)),t).replace("${trustedSql(unbackedEntitySql('facts'))}",unbacked).replace("${trustedSql(outcomeMarkerSql('facts'))}",audit)
add(t,[src,'world',fh,'*','*'],label='planFactPurgeIds')
add(func_template('src/core/engine-sql/takes-reads.ts','planFactPurgeTakes'),[src,[],fh,'*'],label='planFactPurgeTakes')
wd=show('src/core/engine-sql/withdrawal-discovery.ts'); key=re.search(r'const CLAIM_KEYS_SQL = `([^`]+)`',wd).group(1)
add(key,[src,J([dict(visibility='world',fact_hash=fh,subject='*',claim=claim)])],label='claim_keys')
caller=show('src/core/facts/withdrawal-discovery.ts'); owned="(starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope')"
for start,params in [('SELECT DISTINCT p.id',[src,'[]']),('SELECT p.id,p.slug,p.compiled_truth,p.timeline',[src,'[]',0,128,[]]),('SELECT p.id,m.occurrence_id',[src,'[]',0,128,[],0])]:
 t=next(js(x) for x in templates(caller) if x.startswith(start))
 t=t.replace("${onOwnedMemoryPageSql('f')}",owned).replace("${shortlist('p.compiled_truth')}",'lower(p.compiled_truth) LIKE ALL(k.patterns)').replace("${shortlist('p.timeline')}",'lower(p.timeline) LIKE ALL(k.patterns)')
 slot="convert_from(substring(t.body from (s->>'start')::int + 1 for (s->>'end')::int - (s->>'start')::int),'UTF8')"
 t=t.replace('${slotText}',slot).replace('${shortlist(slotText)}','lower('+slot+') LIKE ALL(k.patterns)')
 add(t,params,label=start)
split=re.search(r'const SPLIT_FENCE_SLOTS_SQL = `([^`]+)`',wd).group(1)
add(split,[src,[],0,'',-1,128],label='split_fence_slots')
t=next(js(x) for x in templates(caller) if x.startswith('SELECT c.id,c.page_id'));t=t.replace("${shortlist('c.chunk_text')}",'lower(c.chunk_text) LIKE ALL(k.patterns)')
add(t,[src,'[]',0,128,[]],label='chunks')
add(re.search(r'const TARGET_PAGES_SQL = `([^`]+)`',wd).group(1),[src,[]],label='target_pages')
for k in [10,11,12,13,14]:old(k)
d=olds['s15'];add(d['text'],[src,claim.lower(),J(claim)[1:-1].lower(),J(claim)[1:-1].lower(),10000],label='plan requests')
old(16); old(17); old(18);old(19)
inv=show('src/core/deletion-inventory.ts')
rows=re.findall(r"\['([^']+)', 'out_of_scope', 'probed_reported', '([^']*)'(?:, '([^']*)')?\]",inv)
probe=show('src/core/facts/purge-plan-statements.ts')
named={}
for table,columns,select in re.findall(r"(links|timeline_entries|raw_data): \{ columns: \[([^\]]+)\], select: `([^`]+)`",probe): named[table]=(re.findall("'([^']+)'",columns),select)
for table,cols,probecols in [('context_volunteer_events','source_id slug match_arm rationale channel session_id','rationale'),('mention_gazetteer_entries','source_id name_norm target_slug','name_norm')]+rows:
 old(20);seq[-1]['lane']='tx';labels[-1]='timeout:'+table
 cs=(probecols or cols).split();prefix='SELECT 1 FROM '+table+' WHERE '+('source_id=$1 AND' if 'source_id' in cols.split() else '$1::text IS NOT NULL AND')
 if table in named:cs,prefix=named[table];prefix+=' AND'
 if table=='minion_attachments':match=' OR '.join("position(convert_to($2::text,'UTF8') in "+col+")>0" for col in cs);params=[src,claim]
 else:match=' OR '.join('(strpos(lower('+col+'::text),$2)>0 OR strpos(lower('+col+'::text),$3)>0)' for col in cs);params=[src,claim.lower(),J(claim)[1:-1].lower()]
 select=prefix+' ('+match+')';add('SELECT count(*)::int AS n FROM ('+select+' LIMIT 1001) bounded',params,'tx',label='probe:'+table)
t=func_template('src/core/engine-sql/facts-purge.ts','countFactFingerprintLeftovers');i=iter(range(1,20));t=re.sub(r'\$\{(sourceId|visibility|factHash|subject)\}',lambda m:'$'+str(next(i)),t).replace("${trustedSql(outcomeMarkerSql('facts'))}",audit)
add(t,[src,fh,'world','*','*'],label='leftovers')
add(func_template('src/core/engine-sql/sources.ts','getSource','SELECT id, name'),[src],label='getSource')
old(94);old(95)
add(olds['s15']['text'],[src,claim.lower(),J(claim)[1:-1].lower(),'acme reason',10000],label='findRequestsCarrying')
old(14)
d=olds['s16'];add(d['text'],[J([dict(input_table='facts',input_id='7')]),1001],label='derivedRowsFrom')
print('Reconstruction statements:',len(seq));print('Reconstruction hash:',H(seq));print('Census received hash: 04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38')
for i,s in enumerate(seq):
 if '${' in s['text']:print('UNRESOLVED',i,s['text'])
# Locate an expected-pin digest by independently reverting every known textual delta.
variants={}
variants['raw-id-call']=(1,dict(seq[1],text=seq[1]['text'].replace("($4::text='*' OR entity_slug=$5::text OR", "($4='*' OR entity_slug=$4 OR").replace(')\n    AND NOT ',') AND NOT '),params=[src,'world',fh,'*']))
variants['raw-takes-whitespace']=(2,dict(seq[2],text=seq[2]['text'].replace('\n      WHERE','\n    WHERE').replace('\n        OR','\n      OR')))
variants['no-v2-keys']=(3,dict(seq[3],text=seq[3]['text'].replace("        (SELECT f.fact FROM facts f WHERE f.source_id=$1 AND f.visibility=w.visibility AND gbrain_fact_fingerprint_v2(f.fact)=w.fact_hash LIMIT 1),\n",'')))
variants['no-split-collation']=(7,dict(seq[7],text=seq[7]['text'].replace('m.region COLLATE "C"','m.region')))
expected='cfd632242d68cb5af88173307fdf3d06ff5ff6f8c50e141f3ca62682012d95cc'
found=[]
for n in range(len(variants)+1):
 for keys in itertools.combinations(variants,n):
  a=seq.copy()
  for k in keys:i,v=variants[k];a[i]=v
  if H(a)==expected:found.append(list(keys));print('EXPECTED PIN MATCH',list(keys))
if not found:print('No expected-pin match among known deltas')
capture_ref='ddf550db0450081291da8449116d9c1554508e8d'
capture=show('src/core/engine-sql/chunk-reads.ts',capture_ref)
capture=capture[capture.index('export async function listWithdrawalChunks('):]
capture=re.search(r'sqlFragment`([^`]+)`',capture).group(1)
i=iter(range(1,9));capture=re.sub(r'\$\{[^}]+\}',lambda m:'$'+str(next(i)),capture)
capture_stmt=dict(text=capture,params=[src,0,[],[],'[]',128],lane='pool')
capture_seq=seq.copy();capture_seq[8]=capture_stmt
print('Capture-era chunk-only replacement hash:',H(capture_seq))
assert H(capture_seq)==expected
out={'method':'static textual reconstruction from git show, no repository code execution','ref':P,'statement_count':len(seq),'computed_sha256':H(seq),'census_received_sha256':'04090ae4d65abec9e6103fb5bfeccbc15ffb0814722bc9f1fdd93745d1b37e38','expected_pin_sha256':expected,'expected_pin_matching_reverts':found,'exact_expected_digest_proof':{'capture_ref':capture_ref,'only_replaced_statement_index_zero_based':8,'replacement':capture_stmt,'computed_sha256':H(capture_seq),'expected_pin_matches':H(capture_seq)==expected,'unchanged_statement_count':100},'statements':[dict(index=i,label=labels[i],**s) for i,s in enumerate(seq)]}
open('/code/.plans/part7-preserved-evidence/sqlpin-static-sequence.json','w').write(json.dumps(out,indent=2)+'\n')
