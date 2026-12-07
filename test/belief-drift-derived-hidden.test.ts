import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { scanBeliefDrift } from '../src/core/belief/coverage-report.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`derived.hidden is not drift (${engineCase.name})`, () => {
    test('a newest derived.hidden event with an empty state_hash reports no drift', async () => {
      await beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ facts: ['Acme raised a seed round'] }));
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        await b.engine.executeRaw(`INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type,
            origin, trust_tier, tier_basis, visibility, publication_id, ord, state_hash, cause)
          SELECT decode(md5($2), 'hex'), source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, 'derived.hidden',
            origin, trust_tier, tier_basis, visibility, $3::uuid, 0, '', '{}'::jsonb
          FROM belief_events WHERE id = (SELECT max(id) FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example'
            AND subject_kind <> 'coverage' AND origin <> 'backfill')`, [b.sourceId, randomUUID(), randomUUID()]);
        const scan = await scanBeliefDrift(b.engine, b.sourceId, { deep: true });
        expect(scan.drifted).toEqual([]);
      }, { managed: true, databaseUrl: engineCase.databaseUrl });
    }, 120_000);
  });
}
