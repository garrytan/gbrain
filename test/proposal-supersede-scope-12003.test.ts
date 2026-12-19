import { beforeAll, afterAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { prepareProposalMutation, loadPairFact } from '../src/core/facts/proposal-supersede.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';

let db: PGLiteEngine;
beforeAll(async () => {
  db = new PGLiteEngine();
  await db.connect({ engine: 'pglite' });
  await db.initSchema();
});
afterAll(async () => { await db.disconnect(); });

test('a replacement moved to another entity invalidates a prepared acceptance', async () => {
  await db.executeRaw("INSERT INTO sources(id,name) VALUES('plot','plot') ON CONFLICT DO NOTHING");
  const pair = await db.executeRaw<{ id: number }>(`
    INSERT INTO facts(source_id, entity_slug, fact, source, valid_from)
    VALUES ('plot','fern','planted','chat',now() - interval '1 day'),
           ('plot','fern','sprouted','chat',now()) RETURNING id`);
  const [prior, next] = pair.map(row => Number(row.id));
  const [proposal] = await db.executeRaw<{ id: number }>(`
    INSERT INTO decide_proposals(source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor)
    VALUES ('plot','seeds',0,$1,$2,0.9,0.5) RETURNING id`, [next, prior]);
  const plan = await prepareProposalMutation(db, {
    operation: 'decide_proposal', source_id: 'plot', slug: 'fern',
    authority: { remote: false }, intent: { proposal_id: Number(proposal.id), action: 'accept' },
  } as unknown as Parameters<typeof prepareProposalMutation>[1], { engine: db.kind } as never);
  const validate = () => maintenanceTransaction(db, async tx => {
    await plan.validate!(tx);
    return 'valid';
  }).catch((error: { code?: string }) => error.code);
  expect(await validate()).toBe('valid');
  await db.executeRaw("UPDATE facts SET entity_slug='iris' WHERE id=$1", [next]);
  expect(await validate()).toBe('revision_conflict');
  expect((await loadPairFact(db, prior))!.superseded_by).toBeNull();
});
