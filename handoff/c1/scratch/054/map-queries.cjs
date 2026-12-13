const ts=require('/code/garrytan/gbrain/node_modules/typescript');const fs=require('fs'),path=require('path');
const root='/code/garrytan/gbrain';const refs=JSON.parse(fs.readFileSync('/var/tmp/c1/054/callsites.json','utf8'));
const norm=s=>s.toLowerCase().replace(/\s+/g,' ').replace(/\$\d+/g,'$n').trim();
const tok=s=>new Set(norm(s).match(/[a-z_][a-z_0-9]*/g)||[]);const score=(a,b)=>{let n=0;for(const x of a)if(b.has(x))n++;return 2*n/(a.size+b.size)};
const literals=[];const funcs={};
for(const file of fs.readdirSync(root+'/src/core/engine-sql').filter(x=>x.endsWith('.ts'))){let text=fs.readFileSync(root+'/src/core/engine-sql/'+file,'utf8'),sf=ts.createSourceFile(file,text,99,true);
 function walk(n){if(ts.isFunctionDeclaration(n)&&n.name){funcs[file+'#'+n.name.text]={text:n.getText(sf),line:sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1};}
 if((ts.isStringLiteral(n)||ts.isNoSubstitutionTemplateLiteral(n)||ts.isTemplateExpression(n))&&/\bSELECT\b/i.test(n.text||n.getText(sf))){let p=n;while(p&&!ts.isFunctionDeclaration(p)&&!ts.isVariableDeclaration(p))p=p.parent; literals.push({file,line:sf.getLineAndCharacterOfPosition(n.getStart(sf)).line+1,name:p?.name?.getText(sf)||'?',text:n.text||n.getText(sf),nt:norm(n.text||n.getText(sf)),tokens:tok(n.text||n.getText(sf))});}ts.forEachChild(n,walk);}walk(sf);}
let result=[];
for(const s of refs){const r=s.refusals[0];let qq=r.sql||'';let picks=literals.map(l=>({l,score:l.nt===norm(qq)?2:score(tok(qq),l.tokens)})).sort((a,b)=>b.score-a.score).slice(0,3).map(({l,score})=>({...l,tokens:undefined,nt:undefined,score:+score.toFixed(3),users:Object.entries(funcs).filter(([k,v])=>k.startsWith(l.file+'#')&&v.text.includes(l.name)).map(([k,v])=>({name:k.split('#')[1],line:v.line}))}));result.push({...s,refusals:undefined,query:qq,picks});console.log(s.id,s.site.replace('/code/garrytan/gbrain/',''),'=>',picks.map(p=>`${p.score}:${p.file}:${p.name}(${p.users.map(x=>x.name).join(',')})`).join(' | '));}
fs.writeFileSync('/var/tmp/c1/054/query-matches.json',JSON.stringify(result,null,2));
