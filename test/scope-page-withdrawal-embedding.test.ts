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
import { countStaleFactEmbeddings } from '../src/core/facts/embedding-identity.ts';
import { factWithdrawalSubjectSql, MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG, withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { FACT_INSERT_GUARD_FUNCTION_SQL, FACT_WITHDRAWAL_STAMP_DEFERRED_SETTING } from '../src/core/facts/insert-guard-schema.ts';
import { FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL, ledgerMarksSql, ownedMemoryPageRowSql } from '../src/core/facts/withdrawal-schema.ts';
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
    // An eligible fact with a higher ID puts the withdrawn one inside the candidate batch, so the batch-time check decides.
    const eligible = 'an eligible scope claim saved after the forgotten one';
    await placedFact(eligible, 'memory/scope', null);
    expect(await backfill()).toEqual([eligible]);
  });

  test('the backfill neither counts nor sends a claim on an unbacked name key that a withdrawal under another subject covers', async () => {
    const claim = 'a claim about a person with no page';
    const id = await placedFact(claim, null, 'ghost-example');
    await withdraw('people/someone-else-example', claim);
    expect(await state(id)).toMatchObject({ covered: true, expired: false });
    expect((await countStaleFactEmbeddings(engine, MODEL, dims, SOURCE)).count).toBe(0);
    const eligible = 'an eligible claim about another person with no page';
    await placedFact(eligible, null, 'ghost-eligible-example');
    expect(await backfill()).toEqual([eligible]);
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

  /**
   * Loads 1200 stale facts on `entity` and 200 unrelated withdrawals into their own source and returns, for each
   * fact_withdrawals scan in the census's EXPLAIN ANALYZE, how many times it ran ('never' when it never did).
   * `nestedLoops` forces the plan stale ledger statistics produce (a nested loop that rescans the ledger per fact).
   */
  async function censusLedgerScanLoops(source: string, entity: string, opts: { nestedLoops: boolean }): Promise<string[]> {
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [source]);
    await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, visibility, entity_slug)
      SELECT $1, 'bulk claim ' || n, 'fact', 'notes', 'world', ${entity} FROM generate_series(1, 1200) n`, [source]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT $1, 'world', 'people/sample-' || n, gbrain_fact_fingerprint('other claim ' || n) FROM generate_series(1, 200) n`, [source]);
    await engine.executeRaw('ANALYZE facts');
    await engine.executeRaw('ANALYZE fact_withdrawals');
    let sql = '';
    let params: unknown[] = [];
    const capture = { executeRaw: (q: string, p: unknown[]) => { sql = q; params = p; return engine.executeRaw(q, p as never); } };
    expect((await countStaleFactEmbeddings(capture as never, MODEL, dims, source)).count).toBe(1200);
    const rows = await engine.transaction(async tx => {
      if (opts.nestedLoops) for (const knob of ['enable_hashjoin', 'enable_mergejoin', 'enable_material']) await tx.executeRaw(`SET LOCAL ${knob} = off`);
      return tx.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`, params as never);
    });
    return rows.map(r => String(Object.values(r)[0])).filter(l => /\bon fact_withdrawals\b/.test(l))
      .map(l => /never executed/.test(l) ? 'never' : (l.match(/loops=(\d+)/)?.[1] ?? '?'));
  }
  const perFact = (loops: string[]) => loops.filter(l => l !== 'never' && Number(l) > 1);

  test('the census reads the withdrawal ledger once, not once per fact, for facts on a name with no page', async () => {
    expect(perFact(await censusLedgerScanLoops(`${SOURCE}-bulk-unbacked`, `'ghost-' || n`, { nestedLoops: false }))).toEqual([]);
  });

  test('the census adds no ledger scan for facts on a page-qualified name, even on the nested-loop plan of stale statistics', async () => {
    // Only the keyed v2/v1 pair may run per fact on that plan (#11350 keeps that pair). The unbacked-name check is for
    // facts on a name with no page, so it must not scan the ledger for these.
    const loops = await censusLedgerScanLoops(`${SOURCE}-bulk-backed`, `'people/example'`, { nestedLoops: true });
    expect(perFact(loops)).toHaveLength(2);
  });

  test('a source-scoped census under low work_mem replays no withdrawal of another source per fact', async () => {
    // 150 facts on names with no page in one source, 2500 withdrawals in another. With work_mem too small to hash the
    // ledger, Postgres replays the unbacked-name sublink's rows for each fact, so those rows must be the scoped source's.
    const [local, other] = [`${SOURCE}-scoped`, `${SOURCE}-scoped-other`];
    for (const s of [local, other]) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
    await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, source, visibility, entity_slug)
      SELECT $1, 'scoped claim ' || n, 'fact', 'notes', 'world', 'ghost-scoped-' || n FROM generate_series(1, 150) n`, [local]);
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      SELECT $1, 'world', 'people/sample-' || n, gbrain_fact_fingerprint('other source claim ' || n) FROM generate_series(1, 2500) n`, [other]);
    await engine.executeRaw('ANALYZE facts');
    await engine.executeRaw('ANALYZE fact_withdrawals');
    let sql = '';
    let params: unknown[] = [];
    const capture = { executeRaw: (q: string, p: unknown[]) => { sql = q; params = p; return engine.executeRaw(q, p as never); } };
    expect((await countStaleFactEmbeddings(capture as never, MODEL, dims, local)).count).toBe(150);
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL work_mem = '64kB'`);
      return tx.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${sql}`, params as never);
    });
    // Rows each repeated ledger read returns (Materialize replays and fact_withdrawals rescans with loops > 1).
    const replayed = plan.map(r => String(Object.values(r)[0])).filter(l => /Materialize|\bon fact_withdrawals\b/.test(l))
      .map(l => l.match(/rows=(\d+) loops=(\d+)/)).filter(m => m && Number(m[2]) > 1).map(m => Number(m![1]));
    expect(replayed.filter(rows => rows > 0)).toEqual([]);
  });

  test('the migration changes no fact row, and on a managed brain that held the old guards it makes a re-saved scope claim expire', async () => {
    const migration = MIGRATIONS.find(m => m.name === 'scope_page_withdrawal_guards');
    expect(migration).toBeDefined();
    // The two withdrawal guards as they were before the fix: the canonical rule without its scope-page arm, and without
    // the comparison of the spelling, which came later still.
    const scopeArm = (f: string) => ` OR (${ownedMemoryPageRowSql(f)} AND w.subject = ${f}.source_markdown_slug)`;
    const oldBody = (sql: string, f: string) => {
      const old = sql.split(scopeArm(f)).join('').replaceAll(ledgerMarksSql('w', `${f}.fact`), 'true').replaceAll(ledgerMarksSql('p', `${f}.fact`), 'true');
      expect(old).not.toBe(sql);
      expect(old).not.toContain("source_markdown_slug, '') = 'memory/scope'");
      return old;
    };
    const insertRow = (tx: BrainEngine, claim: string) => tx.executeRaw<{ id: number; expired: boolean }>(
      `INSERT INTO facts (source_id, fact, kind, confidence, source, visibility, notability, source_markdown_slug, entity_slug)
       VALUES ($1, $2, 'fact', 1, 'notes', 'world', 'medium', 'memory/scope', NULL) RETURNING id, expired_at IS NOT NULL AS expired`, [SOURCE, claim]);
    const deferredInsert = (claim: string) => engine.transaction(async tx => {
      await tx.executeRaw(`SELECT set_config('${FACT_WITHDRAWAL_STAMP_DEFERRED_SETTING}', 'on', true)`);
      return Number((await insertRow(tx, claim))[0].id);
    });
    try {
      await engine.executeRaw(oldBody(FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL, 'NEW'));
      await engine.executeRaw(oldBody(FACT_INSERT_GUARD_FUNCTION_SQL, 'n'));
      // Before the fix: the claim forgotten on the scope page and saved there again is stored active, on both paths.
      const covered = 'a scope claim saved active by the old guard';
      await withdraw('memory/scope', covered);
      const [legacy] = await insertRow(engine, covered);
      expect(legacy.expired).toBe(false);
      const legacyDeferred = await deferredInsert(covered);
      expect(await state(legacyDeferred)).toMatchObject({ covered: true, expired: false });
      const before = await state(Number(legacy.id));
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      try {
        await runMigrationSQL(engine, migration!, migration!.sql);
        await migration!.handler!(engine);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      }
      // The rows saved before the fix stay as they were (no row write on a managed brain); the backfill skips them.
      expect(await state(Number(legacy.id))).toMatchObject({ covered: true, expired: false, last_written_at: before.last_written_at });
      expect(await state(legacyDeferred)).toMatchObject({ covered: true, expired: false });
      expect(await backfill()).not.toContain(covered);
      // After the migration the same claim saved again on the scope page is stored expired, on both paths.
      const [resaved] = await insertRow(engine, covered);
      expect(resaved.expired).toBe(true);
      expect(await state(await deferredInsert(covered))).toMatchObject({ covered: true, expired: true });
    } finally {
      await engine.executeRaw(FACT_WITHDRAWAL_PRESERVE_FUNCTION_SQL);
      await engine.executeRaw(FACT_INSERT_GUARD_FUNCTION_SQL);
    }
  });
});
