/**
 * the entity card shows at most three open loops; loops that share a last_activity_at are
 * taken newest id first, like the open_loops listing.
 * Fails when: the card's query orders by last_activity_at alone and LIMIT 3 keeps whichever
 * tied loops the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: entity card open threads over tied last_activity_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let newest: number[] = [];
    const threads = async () => {
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      const out = await operationsByName.entity!.handler(ctx, { name: 'people/alice-example' }) as { card?: { open_threads?: Array<{ loop_id: number }> } };
      return (out.card?.open_threads ?? []).map(thread => Number(thread.loop_id));
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A person.', frontmatter: {} });
      for (let i = 0; i < 12; i++) {
        await engine.executeRaw(`INSERT INTO open_loops(source_id, dedup_key, loop_type, counterparty_slug, summary, detector, last_activity_at)
          VALUES ('default', $1, 'commitment_owed_by_me', 'people/alice-example', $2, 'manual', '2026-01-15T12:00:00Z')`, [`k-${i}`, `loop ${i}`]);
      }
      newest = (await engine.executeRaw<{ id: number }>(`SELECT id FROM open_loops ORDER BY id DESC LIMIT 3`)).map(row => Number(row.id));
    }, 120_000);
    afterAll(async () => { await close(); });

    test('the card shows the three newest tied loops', async () => {
      expect(await threads()).toEqual(newest);
    });

    test('rows rewritten between two calls do not change the card', async () => {
      await engine.executeRaw(`UPDATE open_loops SET summary = summary WHERE id = ANY($1::bigint[])`, [newest]);
      expect(await threads()).toEqual(newest);
    });
  });
}
