/**
 * #11188 / #11189: newestEvent in belief drift scanning skips legacy
 * derived.hidden events with an empty state_hash, preventing false drift
 * while preserving post-hide derived.hidden hashes (#11212) and real drift.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { reconcileSlug, scanBeliefDrift } from '../src/core/belief/coverage-report.ts';
import { beliefBrain, beliefEngineCase, beliefPage } from './helpers/belief-ledger.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`derived.hidden is ignored by belief drift scan (${engineCase.name})`, () => {
    test('a newest derived.hidden event with empty state_hash reports no drift', async () => {
      await beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ facts: ['Acme raised a seed round'] }));
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);

        await b.engine.executeRaw(
          `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type,
              origin, trust_tier, tier_basis, visibility, publication_id, ord, state_hash, cause)
            SELECT decode(md5($2), 'hex'), source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, 'derived.hidden',
              origin, trust_tier, tier_basis, visibility, $3::uuid, 0, '', '{}'::jsonb
            FROM belief_events WHERE id = (SELECT max(id) FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example'
              AND subject_kind <> 'coverage' AND origin <> 'backfill')`,
          [b.sourceId, randomUUID(), randomUUID()],
        );

        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
        expect(await reconcileSlug(b.engine, b.sourceId, 'companies/acme-example')).toBe(0);

      }, { managed: true, databaseUrl: engineCase.databaseUrl });
    }, 120_000);

    test('real drift after a derived.hidden event is still detected', async () => {
      await beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ facts: ['Acme raised a seed round'] }));
        await b.engine.executeRaw(
          `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type,
              origin, trust_tier, tier_basis, visibility, publication_id, ord, state_hash, cause)
            SELECT decode(md5($2), 'hex'), source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, 'derived.hidden',
              origin, trust_tier, tier_basis, visibility, $3::uuid, 0, '', '{}'::jsonb
            FROM belief_events WHERE id = (SELECT max(id) FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example'
              AND subject_kind <> 'coverage' AND origin <> 'backfill')`,
          [b.sourceId, randomUUID(), randomUUID()],
        );
        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);

        await b.engine.executeRaw(
          `UPDATE facts SET fact = 'Acme raised a Series A' WHERE source_id = $1 AND entity_slug = 'companies/acme-example'`,
          [b.sourceId],
        );
        const afterMutation = await scanBeliefDrift(b.engine, b.sourceId, { deep: true });
        expect(afterMutation.drifted.map(d => d.slug)).toEqual(['companies/acme-example']);
      }, { managed: false, databaseUrl: engineCase.databaseUrl });
    }, 120_000);

    test('a stamped post-hide derived.hidden event with a real state_hash is preserved', async () => {
      await beliefBrain(async b => {
        await b.put('companies/acme-example', beliefPage({ facts: ['Acme raised a seed round'] }));
        const [latest] = await b.engine.executeRaw<{ state_hash: string }>(
          "SELECT state_hash FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example' AND state_hash <> '' ORDER BY id DESC LIMIT 1",
          [b.sourceId],
        );
        expect(latest?.state_hash).toBeTruthy();

        await b.engine.executeRaw(
          "INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, origin, trust_tier, tier_basis, visibility, publication_id, ord, state_hash, cause) SELECT decode(md5($2), 'hex'), source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, 'derived.hidden', origin, trust_tier, tier_basis, visibility, $3::uuid, 0, $4, '{}'::jsonb FROM belief_events WHERE id = (SELECT max(id) FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example' AND subject_kind <> 'coverage' AND origin <> 'backfill')",
          [b.sourceId, randomUUID(), randomUUID(), latest!.state_hash],
        );
        await b.engine.executeRaw(
          "DELETE FROM belief_events WHERE source_id = $1 AND slug = 'companies/acme-example' AND event_type <> 'derived.hidden'",
          [b.sourceId],
        );

        expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
      }, { managed: true, databaseUrl: engineCase.databaseUrl });
    }, 120_000);
  });
}
