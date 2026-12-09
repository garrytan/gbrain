import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import ts from '/code/garrytan/gbrain-parts89-94/node_modules/typescript/lib/typescript.js';

// Read-only accounting. No git writes, application imports, database or CLI calls.
const repo='/code/garrytan/gbrain-parts89-94';
const base=process.argv[2]||'05ec8436a9bde6ae72a18e6aea8e06f931b1a721';
const head=process.argv[3]||'4dd0af4b641e6d70fbe682122a923d971d47fa2c';
const prior87='756a5a73d5d912cf973e7f8f755996c7c63bc810';
const provenance=new Map();
// Map surviving line numbers through zero-context hunks. Only unchanged ranges
// qualify as prerequisite evidence; matching snippets elsewhere do not.
function ranges(p){if(provenance.has(p))return provenance.get(p);let a=1,b=1;const unchanged=[],deleted=[];
 const d=git('diff','--no-ext-diff','--no-renames','--unified=0',prior87,head,'--',p);
 for(const l of d.split('\n')){const m=l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);if(!m)continue;const x=+m[1],xn=m[2]===undefined?1:+m[2],y=+m[3],yn=m[4]===undefined?1:+m[4];const as=xn?x:x+1,bs=yn?y:y+1;if(bs>b)unchanged.push([b,bs-1,a]);a=as+xn;b=bs+yn;}unchanged.push([b,Infinity,a]);
 for(const l of git('diff','--no-ext-diff','--no-renames','--unified=0',base,prior87,'--',p).split('\n')){const m=l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);if(m){const n=m[2]===undefined?1:+m[2];if(n)deleted.push([+m[1],+m[1]+n-1]);}}
 const r={unchanged,deleted,priorExists:blob(prior87,p)!==null};provenance.set(p,r);return r;
}
const lineCache=new Map();
function linesAt(rev,p){const k=rev+':'+p;if(!lineCache.has(k))lineCache.set(k,(blob(rev,p)||'').split('\n'));return lineCache.get(k);}
function residual(p,sign,line){const r=ranges(p),range=sign==='+'?r.unchanged.find(([s,e])=>s<=line&&line<=e):null;const inherited=sign==='+'?r.priorExists&&!!range:r.deleted.some(([s,e])=>s<=line&&line<=e);
 const priorLine=inherited&&sign==='+'?range[2]+line-range[0]:undefined;
 if(priorLine!==undefined&&linesAt(head,p)[line-1]!==linesAt(prior87,p)[priorLine-1])throw Error(`prerequisite line-map mismatch ${p}:${line}`);
 return inherited?{owner:'inherited 5–8 unresolved',reason:'residual already in pinned 8.7 prerequisite delta',...(priorLine!==undefined?{prerequisiteLine:priorLine}:{baseLineAlreadyDeletedAt87:line})}:{owner:'9.1–9.4 residual',reason:'residual introduced after pinned 8.7 prerequisite'};}

const out=process.argv[4]||'/code/.plans/parts89-source-accounting';
const manifestPath='/code/.plans/parts89-canonical-ownership.json';
const manifestBytes=fs.readFileSync(manifestPath);
const manifest=JSON.parse(manifestBytes);
const extensions=new Set(['.ts','.tsx','.js','.jsx','.mjs','.cjs','.rs','.sh']);
const excludedDirs=new Set(['test','tests','__tests__','fixtures','fixture','generated','docs','changelog.d','behavior-changes.d']);
function git(...args){return execFileSync('git',['-C',repo,...args],{encoding:'utf8',maxBuffer:100*1024*1024});}
function eligible(p){const b=path.basename(p).toLowerCase();return extensions.has(path.extname(p))&&!b.includes('.generated.')&&!p.split('/').some(x=>excludedDirs.has(x.toLowerCase()))&&!/^(test|tests)\./.test(b)&&!/[._](test|tests|spec)\./.test(b)&&!b.includes('fixture');}
function group(o){if(/^9\.[1-4]$/.test(o))return '9.1–9.4'; if(/^[5-8]\./.test(o))return 'part '+o[0];return o||'unassigned';}
function blob(rev,p){try{return rev==='WORKTREE'?fs.readFileSync(path.join(repo,p),'utf8'):execFileSync('git',['-C',repo,'show',`${rev}:${p}`],{encoding:'utf8',maxBuffer:30*1024*1024,stdio:['ignore','pipe','pipe']});}catch{return null;}}
const inlineTests=new Map();
function rustTestRanges(rev,p){const k=rev+':'+p;if(inlineTests.has(k))return inlineTests.get(k);const text=blob(rev,p)||'';let masked='',i=0;
 // Mask strings and nested comments without losing positions or line breaks.
 const blank=s=>s.replace(/[^\n]/g,' ');
 while(i<text.length){let end=i;const s=text.slice(i);if(s.startsWith('//')){end=text.indexOf('\n',i);if(end<0)end=text.length;}else if(s.startsWith('/*')){let depth=1;end=i+2;while(end<text.length&&depth){if(text.startsWith('/*',end)){depth++;end+=2;}else if(text.startsWith('*/',end)){depth--;end+=2;}else end++;}}else{const raw=s.match(/^(?:b|c)?r(#{0,255})"/);if(raw){const close='"'+raw[1],j=text.indexOf(close,i+raw[0].length);end=j<0?text.length:j+close.length;}else if(s[0]==='"'){end=i+1;while(end<text.length){if(text[end]==='\\'){end+=2;continue;}if(text[end++]==='"')break;}}else if(/^'(?:\\[^\n]|[^'\\\n])'/.test(s)){end=i+s.match(/^'(?:\\[^\n]|[^'\\\n])'/)[0].length;}}
 if(end>i){masked+=blank(text.slice(i,end));i=end;}else masked+=text[i++];}
 const ranges=[];const attr=/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/g;let m;
 while((m=attr.exec(masked))){let j=attr.lastIndex;while(j<masked.length&&masked[j]!=='{'&&masked[j]!==';')j++;if(masked[j]==='{'){let depth=1;j++;while(j<masked.length&&depth){if(masked[j]==='{')depth++;if(masked[j]==='}')depth--;j++;}}else j++;ranges.push([text.slice(0,m.index).split('\n').length,text.slice(0,j).split('\n').length]);attr.lastIndex=j;}
 inlineTests.set(k,ranges);return ranges;
}
const cache=new Map();
function parse(rev,p){const id=rev+':'+p;if(cache.has(id))return cache.get(id);const text=blob(rev,p);if(text===null)return null;
 const sf=ts.createSourceFile(p,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
 const hub=manifest.hubs[p]||{}, rows=[], allRows=[];
 const add=(n,key)=>{const r={start:n.getFullStart(),tokenStart:n.getStart(sf),end:n.end,key};allRows.push(r);if(hub[key])rows.push({...r,owner:hub[key]});if(hub[key+' / #shell'])rows.push({...r,key:key+' / #shell',owner:hub[key+' / #shell'],isShell:true});};
 const normalize=s=>{const scan=ts.createScanner(ts.ScriptTarget.Latest,true,ts.LanguageVariant.Standard,s),v=[];for(let k=scan.scan();k!==ts.SyntaxKind.EndOfFileToken;k=scan.scan())v.push(scan.getTokenText());return v.join(' ');};
 function visit(n,chain=[]){let key,next=chain;
  if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name))key=`var:${n.name.text}`;
  else if(ts.isFunctionDeclaration(n)&&n.name)key=`function:${n.name.text}`;
  else if(ts.isClassDeclaration(n)&&n.name)key=`class:${n.name.text}`;
  else if(ts.isInterfaceDeclaration(n))key=`interface:${n.name.text}`;
  else if(ts.isTypeAliasDeclaration(n))key=`typealias:${n.name.text}`;
  else if((ts.isMethodDeclaration(n)||ts.isMethodSignature(n)||ts.isPropertyDeclaration(n)||ts.isPropertySignature(n)||ts.isGetAccessor(n)||ts.isSetAccessor(n)||ts.isPropertyAssignment(n)||ts.isShorthandPropertyAssignment(n))&&n.name)key=ts.isStringLiteralLike(n.name)?n.name.text:n.name.getText(sf);
  else if(ts.isSpreadAssignment(n)||ts.isSpreadElement(n))key=n.getText(sf);
  else if(ts.isStringLiteralLike(n)&&ts.isArrayLiteralExpression(n.parent))key=n.text;
  if(key){next=[...chain,key];add(n,next.join(' / '));}
  ts.forEachChild(n,c=>visit(c,next));
 }
 visit(sf);
 // The cutter stores reexports and a few top-level statements as normalized
 // token strings; match those exact prefixes rather than guessing by name.
 for(const n of sf.statements){const normalized=normalize(n.getText(sf));for(const k of Object.keys(hub)){if(k.startsWith('reexport:')){const suffix=k.slice(k.indexOf(':',9)+1);if(normalized===suffix)add(n,k);}else if(k.startsWith('stmt:')&&normalized.startsWith(k.slice(5)))add(n,k);}}
 // Full-start trivia is intentional: a member owns its leading JSDoc and
 // separators, not just its executable token span.
 const result={text,sf,rows,allRows,hub};cache.set(id,result);return result;
}
function classify(rev,p,line){const data=parse(rev,p);if(!data)return {owner:'unassigned',reason:'missing blob'};
 const {sf,rows,allRows}=data;const start=sf.getPositionOfLineAndCharacter(line-1,0),end=sf.getLineStarts()[line]??sf.end;
 // Prefer the deepest exact canonical member, never a suffix match.
 const candidates=rows.filter(r=>r.start<end&&start<r.end).sort((a,b)=>(a.end-a.start)-(b.end-b.start)||Number(a.isShell||false)-Number(b.isShell||false)||b.key.split(' / ').length-a.key.split(' / ').length);
 if(candidates.length){const r=candidates[0];const sameLine=candidates.filter(x=>x.start<end&&x.tokenStart>=start&&x.end<=end&&x.key.split(' / ').length===r.key.split(' / ').length);const owners=[...new Set(sameLine.map(x=>x.owner))];if(owners.length>1){const groups=[...new Set(owners.map(group))];return {owner:groups.length===1?groups[0]:'mixed canonical line',reason:groups.length===1?'multiple exact atoms in same accounting group':'physical line intersects different canonical owners',keys:sameLine.map(x=>[x.key,x.owner])};}return {owner:r.owner,reason:'exact canonical atom including leading trivia',key:r.key};}
 const near=allRows.filter(r=>r.tokenStart<end&&start<r.end).sort((a,b)=>(a.end-a.start)-(b.end-b.start));
 return {owner:'unassigned',reason:'no exact canonical atom',key:near[0]?.key||'',text:data.text.slice(start,end).trim()};
}
const changes=[], excluded=[], excludedInline=[], numstat=[];let file='',oldLine=0,newLine=0;
const diffArgs=['diff','--no-ext-diff','--no-renames',base,...(head==='WORKTREE'?[]:[head])];
for(const row of git(...diffArgs,'--numstat','--').trim().split('\n')){const[a,d,p]=row.split('\t');if(p)numstat.push({file:p,added:+a,deleted:+d});}
for(const line of git(...diffArgs,'--unified=0','--').split('\n')){
 if(line.startsWith('diff --git ')){file='';continue;}
 if(line.startsWith('--- a/')){file=line.slice(6);continue;}
 if(line.startsWith('+++ b/')){file=line.slice(6);continue;}
 if(line.startsWith('@@')){const m=line.match(/@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);if(m){oldLine=+m[1];newLine=+m[3];}continue;}
 if(!file||!eligible(file))continue;
 let sign,lineno,rev;if(line.startsWith('+')&&!line.startsWith('+++')){sign='+';lineno=newLine++;rev=head;}else if(line.startsWith('-')&&!line.startsWith('---')){sign='-';lineno=oldLine++;rev=base;}else{if(!line.startsWith('\\')){oldLine++;newLine++;}continue;}
 if(file.endsWith('.rs')&&rustTestRanges(rev,file).some(([s,e])=>s<=lineno&&lineno<=e)){excludedInline.push({file,sign,line:lineno});continue;}
 const hub=!!manifest.hubs[file];const c=hub?classify(rev,file,lineno):{owner:manifest.files[file]||'unassigned',reason:manifest.files[file]?'canonical whole-file':'path absent from canonical manifest'};
 const evidence=(c.owner==='unassigned'||c.owner==='mixed canonical line')?residual(file,sign,lineno):{};
 let final=c.owner==='unassigned'?evidence:c;
 // A hub whose every canonical atom belongs to one part can allocate its
 // orphan imports/header/shell to that part, but only after prerequisite
 // evidence establishes that this is inherited source, not new current work.
 if(c.owner==='unassigned'&&evidence.owner==='inherited 5–8 unresolved'&&hub){const gs=[...new Set(Object.values(manifest.hubs[file]).map(group))];if(gs.length===1&&/^part [5-8]$/.test(gs[0]))final={...evidence,owner:gs[0],reason:'prerequisite-proven scaffold of unanimous canonical hub',key:c.key};}
 changes.push({file,sign,line:lineno,hub,...c,...final,...(c.owner==='mixed canonical line'?{provenance:evidence}:{}),text:line.slice(1)});
}
const sums={},hubSums={},wholeSums={},reasons={},byFile={};
function bump(map,k,sign){const a=map[k]??=[0,0];a[sign==='+'?0:1]++;}
for(const c of changes){const g=group(c.owner);bump(sums,g,c.sign);bump(c.hub?hubSums:wholeSums,g,c.sign);bump(reasons,c.reason,c.sign);const f=byFile[c.file]??={};bump(f,g,c.sign);}
for(const n of numstat){if(!eligible(n.file))excluded.push(n);else{const found=[...changes,...excludedInline].filter(c=>c.file===n.file);if(found.filter(c=>c.sign==='+').length!==n.added||found.filter(c=>c.sign==='-').length!==n.deleted)throw Error('numstat mismatch '+n.file);}}
const unassigned=changes.filter(c=>['unassigned','inherited 5–8 unresolved','9.1–9.4 residual','mixed canonical line'].includes(c.owner));
fs.writeFileSync(out+'-lines.json',JSON.stringify(changes,null,2)+'\n');
const count=(map,k)=>map[k]||[0,0];
const current=count(sums,'9.1–9.4'),late=count(sums,'9.1–9.4 residual');
const mixedCurrent=changes.filter(c=>c.owner==='mixed canonical line'&&c.keys.some(([,o])=>/^9\.[1-4]$/.test(o))).reduce((a,c)=>(a[c.sign==='+'?0:1]++,a),[0,0]);
const cap={nominal:15000,canonical:current,unmanifestedAfter87:late,conservative:[current[0]+late[0]+mixedCurrent[0],current[1]+late[1]+mixedCurrent[1]],mixedWithCurrent:mixedCurrent};
cap.gross=cap.conservative[0]+cap.conservative[1];cap.headroom=cap.nominal-cap.gross;
// Positive controls prevent silently claiming zero attribution: each mechanism
// must recognize changed source in this pinned comparison.
if(base==='05ec8436a9bde6ae72a18e6aea8e06f931b1a721'&&head==='4dd0af4b641e6d70fbe682122a923d971d47fa2c'){
 for(const why of ['canonical whole-file','exact canonical atom including leading trivia','prerequisite-proven scaffold of unanimous canonical hub','multiple exact atoms in same accounting group','physical line intersects different canonical owners'])if(!reasons[why]?.[0])throw Error('missing positive control: '+why);
 if(!excludedInline.length)throw Error('inline-test exclusion positive control failed');
 if(changes.some(c=>/PromotionReceipts/.test(c.key||'')))throw Error('removed receipt member still counted');
}
const report={base,cap,prerequisite87:prior87,excludedInlineRustTests:excludedInline.reduce((a,c)=>(a[c.sign==='+'?0:1]++,a),[0,0]),head:head==='WORKTREE'?{commit:git('rev-parse','HEAD').trim(),worktree:true}:head,manifestSha256:crypto.createHash('sha256').update(manifestBytes).digest('hex'),sums,hubSums,wholeSums,reasons,total:changes.reduce((a,c)=>(a[c.sign==='+'?0:1]++,a),[0,0]),eligibleFiles:Object.keys(byFile).length,hubFiles:Object.keys(byFile).filter(p=>manifest.hubs[p]).length,byFile,excluded};
fs.writeFileSync(out+'.json',JSON.stringify(report,null,2)+'\n');
fs.writeFileSync(out+'-unassigned.json',JSON.stringify(unassigned,null,2)+'\n');
console.log(JSON.stringify({...report,byFile:undefined,excluded:undefined},null,2));
console.log('unassigned files:',Object.entries(byFile).filter(([,x])=>x.unassigned).sort((a,b)=>b[1].unassigned.reduce((x,y)=>x+y,0)-a[1].unassigned.reduce((x,y)=>x+y,0)).map(([p,x])=>p+' '+x.unassigned.join('/')).join('\n'));
