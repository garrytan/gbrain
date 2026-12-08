/** Real-engine horizon foundation parity. Exercises typed reads and writes, missing takes, source isolation and round trips. */
import {describe,expect} from 'bun:test';
import type {BrainEngine} from '../../src/core/engine.ts';
import {parityArms} from './harness.ts';
import {testBackends} from '../helpers/test-backends.ts';
const {parityTest}=parityArms(testBackends());
const body=(title:string)=>({type:'note' as const,title,compiled_truth:'Body.',timeline:''});
async function datedTakes(engine: BrainEngine, slug: string, claims: string[], sourceId = 'default') {
  const page = await engine.putPage(slug, body(slug), { sourceId });
  const pageId = Number(page.id);
  await engine.addTakesBatch(claims.map((claim, i) => ({ page_id: pageId, row_num: i + 1, claim, kind: 'bet', holder: 'alice-example', weight: 0.6, since_date: '2023-02-01' })));
  const ids: number[] = [];
  for (let row = 1; row <= claims.length; row++) ids.push((await engine.findTakeId(pageId, row))!);
  return { pageId, ids };
}


describe('engine parity: take horizon foundation',()=>{
  parityTest('the horizon members refuse a horizon for a missing take and read a missing take as null', {
    methods: ['putPage', 'addTakesBatch', 'findTakeId', 'readTakeClaim', 'upsertTakeHorizon', 'deleteTakeHorizon', 'listTakeHorizons', 'listHorizonScanRows'],
  }, async (engine) => {
    const { ids } = await datedTakes(engine, 'notes/h-member', ['Member-example will ship by 2027']);
    const missing = ids[0]! + 1000;
    const current=await engine.readTakeClaim(ids[0]!);
    if(current===null)throw new Error('fixture take has no claim');
    await engine.upsertTakeHorizon({takeId:ids[0]!,claimSha256:'round-trip',horizonDate:'2027-12-31',basis:'owner'});
    const saved=await engine.listTakeHorizons([ids[0]!]);
    expect(saved.map(({take_id,set_at,...r})=>r)).toEqual([{horizon_date:'2027-12-31',basis:'owner',claim_sha256:'round-trip',claim:current}]);
    expect(await engine.deleteTakeHorizon(ids[0]!)).toBe(true);
    const got = {
      claim: await engine.readTakeClaim(ids[0]!),
      missingClaim: await engine.readTakeClaim(missing),
      missingUpsert: await engine.upsertTakeHorizon({ takeId: missing, claimSha256: 'x', horizonDate: '2027-12-31', basis: 'owner' }).then(() => 'ok', (e: Error) => e.message),
      missingDelete: await engine.deleteTakeHorizon(missing),
      none: await engine.listTakeHorizons([missing]),
      // The scan reads every live take with no horizon as a row with null horizon fields; the id is left out (not stable across arms).
      scan: (await engine.listHorizonScanRows('default')).map(({ id: _id, ...rest }) => rest),
      otherSource: await engine.listHorizonScanRows('no-such-source'),
    };
    expect(got).toEqual({
      claim: 'Member-example will ship by 2027', missingClaim: null,
      missingUpsert: 'insert or update on table "take_horizons" violates foreign key constraint "take_horizons_take_id_fkey"',
      missingDelete: false, none: [],
      scan: [{ claim: 'Member-example will ship by 2027', since_date: '2023-02-01', basis: null, claim_sha256: null, horizon_date: null }],
      otherSource: [],
    });
    return got;
  });
});
