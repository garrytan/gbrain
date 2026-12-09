import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { makeEngineWithFake, withPinnedSqlEnvironment } from './test/helpers/postgres-engine-sql-cases.ts';
import { listContestedProposalPairs } from './src/core/engine-sql/facts-trust.ts';
const masterSource = execFileSync('git', ['show', '72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/contested-claims.ts'], {encoding:'utf8'});
const queryStart = masterSource.indexOf("      'SELECT p.id, x.id AS delivered");
const queryEnd = masterSource.indexOf(', [ids]);', queryStart);
const queryExpr = masterSource.slice(queryStart, queryEnd);
const helperStart = masterSource.indexOf('const active =');
const helperEnd = masterSource.indexOf('/** Adds contested', helperStart);
const helper = masterSource.slice(helperStart, helperEnd).replaceAll(': string', '').replaceAll(': ContestedReadPolicy', '');
const { projectionEligibleSql } = await import('./src/core/eligibility/sql.ts');
const { privateFactFilterForCaller } = await import('./src/core/search/private-visibility.ts');
const original = new Function('projectionEligibleSql','privateFactFilterForCaller',`return function(policy) { ${helper}; return ${queryExpr}; }`)(projectionEligibleSql,privateFactFilterForCaller);
const out=[];
await withPinnedSqlEnvironment(undefined, async()=>{
 for(const [label, policy] of [
  ['local',{remote:false,excludePrivate:false}],
  ['remote, private hidden',{remote:true,excludePrivate:true}],
  ['remote, trust floor',{remote:true,excludePrivate:false,eligibility:{floor:'user_confirmed',suppressFlagged:true}}]
 ] as const){
  let typedText=''; await listContestedProposalPairs(async(text)=>{typedText=text;return [];},[1,2],policy as any);
  const expected=original(policy);
  if(typedText!==expected)throw new Error('master mismatch '+label);
  out.push({label,masterEqualsTyped:typedText===expected,length:typedText.length,sha256:createHash('sha256').update(typedText).digest('hex'),masterSource:'72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/contested-claims.ts'});
 }
});
writeFileSync('/code/.plans/part7-preserved-evidence/sqlpin-safe-refresh-proof.json',JSON.stringify(out,null,2)+'\n');
console.log(JSON.stringify(out));
