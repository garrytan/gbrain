#!/usr/bin/python3
import pathlib,re,json,subprocess
text=pathlib.Path('/code/.uploaded_artifacts/11581.md').read_text();rows=[]
for line in text.splitlines():
 if not line.startswith('|`'):continue
 fields=line.split('|')[1:-1];key=fields[0].strip('`');owner=fields[1].split('→')[0].strip()
 row={'key':key,'owner':owner,'receiver':'8.6 single owner' if owner=='8.6' else '5b triage','recordedIssue':fields[2],'datedPinVerified':False,'expiry':'unknown','classification':'incomplete/unpaired; no clearance'}
 if key=='listTakeNudges#default':
  row.update(classification='populated three-engine parity proved for the new API; no master raw counterpart; not master-equivalent',evidence=['/var/tmp/parts89-nudges86-pre.log','/var/tmp/parts89-nudges86-omitted-pre.log','/var/tmp/parts89-nudges86-absent-post.log'],forms=['explicit null','omitted source','undefined source','named source','unknown named source','filters and ordering'],result='2 pass, 0 fail, 47 expects in ordinary and final managed runs; required Rust addon; populated absent-source forms proved')
 rows.append(row)
assert len(rows)==21 and sum(r['owner'].startswith('5.') for r in rows)==17 and sum(r['owner'].startswith('6.') for r in rows)==3
for name in ['parts89-nudges86-pre.log','parts89-nudges86-omitted-pre.log','parts89-nudges86-absent-post.log']:assert pathlib.Path('/var/tmp',name).exists()
result={'baselineMasterEquivalent':485,'originalForms':506,'originalResiduals':21,'part5':17,'part6':3,'part8':1,'automaticPromotions':0,'masterEquivalentAfter':485,'newApiPositiveParity':1,'stillUnpairedWithoutMasterCounterpart':1,'externalIncomplete':20,'ownedContentBlocker':'separate, not a 22nd key','rows':rows}
pathlib.Path('/code/.plans/parts89-residual-classification.json').write_text(json.dumps(result,indent=2));print(json.dumps({k:v for k,v in result.items() if k!='rows'},indent=2))
