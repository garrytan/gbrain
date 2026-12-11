/**
 * A claim on the scope page (memory/scope) is forgotten for that page alone: its withdrawal subject is 'memory/scope'
 * (access/member-facts.ts factWithdrawalSubjectSql). The fact embedding backfill and the two insert guards each spelled
 * their own copy of which subjects cover a fact, and none had the scope-page arm of the canonical rule
 * (withdrawalCoversFactSql), nor the backfill the unbacked-name-key arm. So a forgotten scope claim stayed eligible for
 * embedding and its text went to the embedding provider, and the same claim saved again on the scope page was stored
 * active. Each case below states the canonical answer and checks that the backfill and the guards agree with it, and
 * that the migration, which only replaces the guard functions, changes no row. Both backends (Postgres through the e2e twin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { countStaleFactEmbeddings, notWithdrawnEmbeddingFactSql } from '../src/core/facts/embedding-identity.ts';
import { factFingerprintsLateralSql } from '../src/core/facts/withdrawal-join-sql.ts';
import { factWithdrawalSubjectSql, MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG, withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { FACT_WITHDRAWAL_STAMP_DEFERRED_SETTING } from '../src/core/facts/insert-guard-schema.ts';
import { MIGRATIONS, runMigrationSQL } from '../src/core/migrate.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE = 'scope-withdrawal-embed';
const MODEL = 'openai:text-embedding-3-small';

// withdrawal-schema.ts spells the owned memory pages as literals so the schema fragments import nothing else.
test('the canonical withdrawal rule names the same owned memory pages as access/principals.ts', () => {
  expect([MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG]).toEqual(['memory/members/', 'memory/scope']);
});

for (const backend of testBackends()) describe(`scope-page withdrawal vs embedding backfill and insert guards (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 0;
  let sent: string[] = [];

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);
    dims = (await readFactsEmbeddingDim(engine)).dims!;
    await engine.setConfig('embedding_model', MODEL);
    await engine.setConfig('embedding_dimensions', String(dims));
    configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test-key' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      sent.push(...values);
      return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(dims).fill(0.25)) };
    }) as never);
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (backend === 'postgres') {
      const { teardownDB } = await import('./e2e/helpers.ts');
      await teardownDB();
    } else await engine?.disconnect();
  });

  /** An active fact placed on `slug` with `entity` after it was saved, so no insert guard has judged it there. */
  async function placedFact(claim: string, slug: string | null, entity: string | null): Promise<number> {
    const row = await engine.insertFact({ fact: claim, kind: 'fact', confidence: 1, source: 'notes', visibility: 'world', notability: 'medium' }, { source_id: SOURCE });
    await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2, entity_slug = $3 WHERE id = $1', [row.id, slug, entity]);
    return Number(row.id);
  }

  const withdraw = (subject: string, claim: string, visibility = 'world') => engine.executeRaw(
    'INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, $2, $3, gbrain_fact_fingerprint($4))',
    [SOURCE, visibility, subject, claim]);

  async function state(id: number) {
    const [row] = await engine.executeRaw<{ subject: string; expired: boolean; covered: boolean; last_written_at: string | null }>(
      `SELECT ${factWithdrawalSubjectSql('f')} AS subject, f.expired_at IS NOT NULL AS expired, f.last_written_at::text AS last_written_at,
         EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
           AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversFactSql('w', 'f')}) AS covered
       FROM facts f WHERE f.id = $1`, [id]);
    return row;
  }

  async function backfill(): Promise<string[]> {
    sent = [];
    await embedStaleFacts(engine, { sourceId: SOURCE, yes: true, maxCostUsd: 1 } as never);
    return sent;
  }

  test('the backfill neither counts nor sends a scope-page claim its memory/scope withdrawal covers', async () => {
    const claim = 'the scope page secret claim';
    const id = await placedFact(claim, 'memory/scope', null);
    expect((await state(id)).subject).toBe('memory/scope');
    await withdraw('memory/scope', claim);
    expect(await state(id)).toMatchObject({ covered: true, expired: false });
    expect((await countStaleFactEmbeddings(engine, MODEL, dims, SOURCE)).count).toBe(0);
    expect(await backfill()).not.toContain(claim);
  });

  test('the backfill neither counts nor sends a claim on an unbacked name key that a withdrawal under another subject covers', async () => {
    const claim = 'a claim about a person with no page';
    const id = await placedFact(claim, null, 'ghost-example');
    await withdraw('people/someone-else-example', claim);
    expect(await state(id)).toMatchObject({ covered: true, expired: false });
    expect((await countStaleFactEmbeddings(engine, MODEL, dims, SOURCE)).count).toBe(0);
    expect(await backfill()).not.toContain(claim);
  });

  test('a scope-page claim whose withdrawal names another subject is still embedded', async () => {
    const claim = 'a scope claim forgotten only about someone else';
    const id = await placedFact(claim, 'memory/scope', null);
    await withdraw('people/bob-example', claim);
    expect(await state(id)).toMatchObject({ covered: false, expired: false });
    expect(await backfill()).toContain(claim);
  });

  test('saving the claim again on the scope page after its withdrawal stores it expired (per-row insert guard)', async () => {
    const claim = 'a second scope claim re-saved after forget';
    await withdraw('memory/scope', claim);
    const [row] = await engine.executeRaw<{ id: number; expired: boolean }>(
      `INSERT INTO facts (source_id, fact, kind, confidence, source, visibility, notability, source_markdown_slug, entity_slug)
       VALUES ($1, $2, 'fact', 1, 'notes', 'world', 'medium', 'memory/scope', NULL) RETURNING id, expired_at IS NOT NULL AS expired`, [SOURCE, claim]);
    expect(row.expired).toBe(true);
    expect(await backfill()).not.toContain(claim);
  });

  test('a deferred insert of the claim on the scope page is expired by the end of the statement (statement insert guard)', async () => {
    const claim = 'a third scope claim saved through the bulk fence path';
    await withdraw('memory/scope', claim);
    const id = await engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('${FACT_WITHDRAWAL_STAMP_DEFERRED_SETTING}', 'on', true)`);
      const [row] = await tx.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, fact, kind, confidence, source, visibility, notability, source_markdown_slug, entity_slug)
         VALUES ($1, $2, 'fact', 1, 'notes', 'world', 'medium', 'memory/scope', NULL) RETURNING id`, [SOURCE, claim]);
      return Number(row.id);
    });
    expect(await state(id)).toMatchObject({ covered: true, expired: true });
    expect(await backfill()).not.toContain(claim);
  });

  test('the bulk eligibility scans never probe the withdrawal ledger once per fact (no per-row SubPlan on fact_withdrawals)', async () => {
    const rows = await engine.executeRaw<Record<string, string>>(`EXPLAIN (COSTS OFF) SELECT count(*) FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
      WHERE f.source_id = $1 AND ${notWithdrawnEmbeddingFactSql('fp')}`, [SOURCE]);
    const lines = rows.map(r => String(Object.values(r)[0]));
    const indent = (line: string) => line.length - line.trimStart().length;
    const perRowProbes = lines.flatMap((line, i) => {
      if (!/^\s*SubPlan\b/.test(line)) return [];
      const body: string[] = [];
      for (let j = i + 1; j < lines.length && indent(lines[j]) > indent(line); j++) body.push(lines[j]);
      return body.filter(l => /\bon fact_withdrawals\b/.test(l));
    });
    expect(perRowProbes).toEqual([]);
  });

  test('the migration changes no fact row and upgrades a managed brain that holds a covered scope-page row', async () => {
    const migration = MIGRATIONS.find(m => m.name === 'scope_page_withdrawal_guards');
    expect(migration).toBeDefined();
    const covered = 'a scope claim left active before the fix';
    const coveredId = await placedFact(covered, 'memory/scope', null);
    await withdraw('memory/scope', covered);
    const before = await state(coveredId);
    expect(before).toMatchObject({ covered: true, expired: false });
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    try {
      await runMigrationSQL(engine, migration!, migration!.sql);
      await migration!.handler!(engine);
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    }
    // The row stays as it was; the backfill skips it by the canonical rule, as for every row left active before the fix.
    expect(await state(coveredId)).toMatchObject({ covered: true, expired: false, last_written_at: before.last_written_at });
    expect(await backfill()).not.toContain(covered);
  });
});
