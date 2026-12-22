/**
 * Consolidate and restated facts. When the same claim is said again on a later date, the upkeep consolidate step used to
 * end each earlier copy on the next copy's valid_from, so the value's active record started at its last restatement and
 * the date it was first stated was no longer on any active row. A restatement is the value still holding: a member ends
 * only at the valid_from of the next member that says something else.
 *
 * The cluster is seeded as a real embedder leaves identical text: one stored embedding for every copy, no tuned cosine.
 * Unmanaged (the closing chain in consolidate.ts) and managed (the closes in prepared-maintenance.ts), PGLite always and
 * Postgres too when DATABASE_URL is set (test/e2e wrapper). New consolidations only; nothing rewrites consolidated rows.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

const SLUG = 'people/alice-example';
const REMOTE = 'Alice Example prefers remote work.';
const OFFICE = 'Alice Example prefers office work.';
const OSLO = 'Alice Example lives in Oslo.';
const BERGEN = 'Alice Example lives in Bergen.';
const MRR = 'Alice Example reports monthly recurring revenue.';

async function seedFacts(engine: BrainEngine, sourceId: string, statements: Array<[string, string, number?]>): Promise<void> {
  const [{ t }] = await engine.executeRaw<{ t: string }>("SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'");
  const dim = Number(t.match(/\((\d+)\)/)![1]);
  const vec = '[' + Array.from({ length: dim }, (_, k) => (k % 7 === 0 ? 0.3 : 0.01)).join(',') + ']';
  for (const [text, day, value] of statements) {
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, embedding, embedded_at, embedding_model, embedded_text_hash,
        claim_metric, claim_value, claim_unit, claim_period)
      VALUES ($1, $2, $3, 'event', 'cli:extract-conversation-facts:v1', 'world', 1, $4::timestamptz, $5::vector, now(), 'openai:text-embedding-3-large', md5($3), $6, $7, $8, $9)`,
      [sourceId, SLUG, text, `${day}T00:00:00Z`, vec, value === undefined ? null : 'mrr', value ?? null, value === undefined ? null : 'USD', value === undefined ? null : 'monthly']);
  }
}
const chain = async (engine: BrainEngine, sourceId: string) => (await engine.executeRaw<{ fact: string; vf: string; vu: string | null; consolidated: boolean }>(
  `SELECT fact, to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS vf, to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS vu,
     consolidated_at IS NOT NULL AS consolidated FROM facts WHERE source_id = $1 AND entity_slug = $2 ORDER BY valid_from, id`, [sourceId, SLUG]));

for (const backend of testBackends()) describe(`[${backend}] consolidate keeps restated facts open`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const unmanaged = async (statements: Array<[string, string, number?]>, dedupVeto?: 'off') => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      if (dedupVeto) await engine.setConfig('facts.dedup_veto', dedupVeto);
      const sourceId = await newSource(engine);
      await putPage(engine, sourceId, SLUG, page('person', 'Alice Example', 'Alice Example is a designer.'));
      await seedFacts(engine, sourceId, statements);
      await runPhaseConsolidate(engine, { sourceId });
      return await chain(engine, sourceId);
    } finally { await close(); }
  };

  test('a value restated without change keeps no end date, and its first-stated date stays on an active row', async () => {
    expect(await unmanaged([[REMOTE, '2025-03-01'], [REMOTE, '2025-06-01'], [REMOTE, '2025-09-01']])).toEqual([
      { fact: REMOTE, vf: '2025-03-01', vu: null, consolidated: true },
      { fact: REMOTE, vf: '2025-06-01', vu: null, consolidated: true },
      { fact: REMOTE, vf: '2025-09-01', vu: null, consolidated: true },
    ]);
  }, 300_000);

  test('restated copies all end when the value changes, at the date it changed, when facts.dedup_veto is off', async () => {
    expect(await unmanaged([[REMOTE, '2025-03-01'], [REMOTE, '2025-06-01'], [OFFICE, '2025-09-01']], 'off')).toEqual([
      { fact: REMOTE, vf: '2025-03-01', vu: '2025-09-01', consolidated: true },
      { fact: REMOTE, vf: '2025-06-01', vu: '2025-09-01', consolidated: true },
      { fact: OFFICE, vf: '2025-09-01', vu: null, consolidated: true },
    ]);
  }, 300_000);

  test('#13216: by default a claim in other words ends nothing, since a changed value reads like a second fact', async () => {
    expect(await unmanaged([[REMOTE, '2025-03-01'], [REMOTE, '2025-06-01'], [OFFICE, '2025-09-01']])).toEqual([
      { fact: REMOTE, vf: '2025-03-01', vu: null, consolidated: true },
      { fact: REMOTE, vf: '2025-06-01', vu: null, consolidated: true },
      { fact: OFFICE, vf: '2025-09-01', vu: null, consolidated: false },
    ]);
  }, 300_000);

  test('sb2-02: differing mid-sentence proper nouns (Oslo vs Bergen) stay separate under default facts.dedup_veto=on and cluster when off', async () => {
    const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
    try {
      const sourceId = await newSource(engine);
      await putPage(engine, sourceId, SLUG, page('person', 'Alice Example', 'Alice Example is a designer.'));
      await seedFacts(engine, sourceId, [[OSLO, '2025-03-01'], [OSLO, '2025-06-01'], [BERGEN, '2025-09-01']]);
      await runPhaseConsolidate(engine, { sourceId });
      expect(await chain(engine, sourceId)).toEqual([
        { fact: OSLO, vf: '2025-03-01', vu: null, consolidated: true },
        { fact: OSLO, vf: '2025-06-01', vu: null, consolidated: true },
        { fact: BERGEN, vf: '2025-09-01', vu: null, consolidated: false },
      ]);

      const sourceOff = await newSource(engine);
      await engine.setConfig('facts.dedup_veto', 'off');
      await putPage(engine, sourceOff, SLUG, page('person', 'Alice Example', 'Alice Example is a designer.'));
      await seedFacts(engine, sourceOff, [[OSLO, '2025-03-01'], [OSLO, '2025-06-01'], [BERGEN, '2025-09-01']]);
      await runPhaseConsolidate(engine, { sourceId: sourceOff });
      expect(await chain(engine, sourceOff)).toEqual([
        { fact: OSLO, vf: '2025-03-01', vu: '2025-09-01', consolidated: true },
        { fact: OSLO, vf: '2025-06-01', vu: '2025-09-01', consolidated: true },
        { fact: BERGEN, vf: '2025-09-01', vu: null, consolidated: true },
      ]);
    } finally { await close(); }
  }, 300_000);

  test('a typed value that changed under the same claim text is not a restatement: the older value ends', async () => {
    expect(await unmanaged([[MRR, '2025-03-01', 50000], [MRR, '2025-06-01', 50000], [MRR, '2025-09-01', 75000]])).toEqual([
      { fact: MRR, vf: '2025-03-01', vu: '2025-09-01', consolidated: true },
      { fact: MRR, vf: '2025-06-01', vu: '2025-09-01', consolidated: true },
      { fact: MRR, vf: '2025-09-01', vu: null, consolidated: true },
    ]);
  }, 300_000);

  test('managed: a typed value that changed under the same claim text ends the older value', () => managedBrain(async ({ engine, ctx }) => {
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SLUG, request_id: randomUUID(), content: page('person', 'Alice Example', 'Alice Example is a designer.') } });
    await settleManagedGitEffects(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try { await seedFacts(engine, 'default', [[MRR, '2025-03-01', 50000], [MRR, '2025-06-01', 50000], [MRR, '2025-09-01', 75000]]); }
    finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
    await runPhaseConsolidate(engine, { sourceId: 'default' });
    expect(await chain(engine, 'default')).toEqual([
      { fact: MRR, vf: '2025-03-01', vu: '2025-09-01', consolidated: true },
      { fact: MRR, vf: '2025-06-01', vu: '2025-09-01', consolidated: true },
      { fact: MRR, vf: '2025-09-01', vu: null, consolidated: true },
    ]);
  }, { databaseUrl }), 300_000);

  test('managed: the publication closes restated database rows the same way', () => managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('facts.dedup_veto', 'off');
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug: SLUG, request_id: randomUUID(), content: page('person', 'Alice Example', 'Alice Example is a designer.') } });
    await settleManagedGitEffects(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try { await seedFacts(engine, 'default', [[REMOTE, '2025-03-01'], [REMOTE, '2025-06-01'], [OFFICE, '2025-09-01'], [OFFICE, '2025-12-01']]); }
    finally { await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
    await runPhaseConsolidate(engine, { sourceId: 'default' });
    expect(await chain(engine, 'default')).toEqual([
      { fact: REMOTE, vf: '2025-03-01', vu: '2025-09-01', consolidated: true },
      { fact: REMOTE, vf: '2025-06-01', vu: '2025-09-01', consolidated: true },
      { fact: OFFICE, vf: '2025-09-01', vu: null, consolidated: true },
      { fact: OFFICE, vf: '2025-12-01', vu: null, consolidated: true },
    ]);
  }, { databaseUrl }), 300_000);
});
