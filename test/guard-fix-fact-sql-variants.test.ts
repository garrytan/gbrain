import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {findActiveSingleFact,findActiveUnlinkedFactCopy} from '../src/core/engine-sql/facts-purge.ts';
import pins from './fixtures/guard-fix-fact-sql-pins.json';

// Independent byte pins captured at accepted a26293562f, including every truthy/falsy flag combination.
test('complete fact SQL table preserves all 18 pre-fix statements and ordered parameter arrays',async()=>{
const out:{sql:string;params?:unknown[]}[]=[];
const raw=async(sql:string,params?:unknown[])=>{out.push({sql,params});return [];};
for(const pageSlug of [null,'','memory/members/alice-example'])for(const remoteFloor of [false,true])for(const newest of [false,true])await findActiveSingleFact(raw as never,{sourceId:'default',entitySlug:null,visibility:'world',fact:'A claim',attributedTo:null,pageSlug,remoteFloor,newest});
for(const pageSlug of [null,'','memory/members/alice-example'])for(const excludePrivate of [false,true])await findActiveUnlinkedFactCopy(raw as never,{sourceId:'default',visibility:'world',fact:'A claim',pageSlug,excludePrivate});
expect(out.map(row=>({sha256:createHash('sha256').update(row.sql).digest('hex'),params:row.params}))).toEqual(pins);
});
