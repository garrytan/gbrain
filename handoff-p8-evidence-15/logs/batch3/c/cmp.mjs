import fs from 'fs';
const doc=fs.readFileSync('docs/designs/RUST_STORE_CRATE_BOUNDARIES.md','utf8');
const app=doc.slice(doc.indexOf('## Appendix A'));
const rows={};let dom='';
for(const l of app.split('\n')){
 const h=l.match(/^### (\w+) → (\w+)/); if(h){dom=h[1]+'>'+h[2];continue;}
 const m=l.match(/^\| `([^`]+)` \| `([^`]+)` \| (\d+)( \(test\))? \|/);
 if(m) rows[dom+'|'+m[1]+'|'+m[2]]=+m[3];
}
const edges=fs.readFileSync('/var/tmp/p8/logs/batch3/c/edges.tsv','utf8').trim().split('\n').slice(1).map(l=>l.split('\t'));
let n=0;
for(const e of edges){const k=e[0]+'>'+e[2]+'|'+e[1]+'|'+e[3]; if(rows[k]!==+e[4]){console.log(k,'doc',rows[k],'now',e[4]);n++;}}
console.log('diffs',n,'edges',edges.length,'rows',Object.keys(rows).length);
