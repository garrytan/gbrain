/**
 * #11477: keep withdrawal overlay (`withdrawalDates`) and malformed-fence guard
 * (`ambiguousFenceMatchesWithdrawal`) off per-pair OR join filters against
 * `fact_withdrawals` / `fact_purges`.
 *
 * Protects:
 * - Both statements unpivot (fp, fp_v1) so `w.fact_hash = ...` is always a join
 *   key (Hash Cond, Merge Cond, or Index Cond), never an OR Join Filter that
 *   compares every incoming fence row with every withdrawal of the source.
 * - With a non-null subject, the index path keeps (source_id, visibility, fact_hash)
 *   in Index Cond: on `fact_withdrawals_pkey` with the subject as well, or on
 *   idx_fact_withdrawals_hash, where the planner may check the subject, its last column, on that fingerprint's few entries.
 * - Result equivalence with the legacy OR query across v2/v1 hashes, earliest
 *   withdrawal date, visibility, subject vs '*' vs null subject, purges, empty
 *   fences, and already-struck rows.
 *
 * Runs on both PGLite and real Postgres (via test/e2e/facts-withdrawal-lookup-plan-11477-postgres.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { parseFactsFence, renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { assertPreparedFactWithdrawals, preserveWithdrawnFenceRows } from '../src/core/facts/withdrawal.ts';
import { FACT_WITHDRAWALS_HASH_INDEX } from '../src/core/facts/withdrawal-schema.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Node Type': string;
  'Join Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Hash Cond'?: string;
  'Merge Cond'?: string;
  'Index Cond'?: string;
  'Join Filter'?: string;
  'Filter'?: string;
  Plans?: PlanNode[];
}

interface CapturedStatement {
  sql: string;
  params: unknown[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

function parseExplainJson(rows: Array<{ 'QUERY PLAN': unknown }>): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (Array.isArray(parsed) ? parsed[0] : parsed).Plan as PlanNode;
}

function captureEngine(base: BrainEngine): { proxy: BrainEngine; statements: CapturedStatement[] } {
  const statements: CapturedStatement[] = [];
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return (sql: string, params: unknown[] = []) => {
          statements.push({ sql, params });
          return target.executeRaw(sql, params);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, statements };
}

function hasFactHashOrJoinFilter(root: PlanNode): boolean {
  return collectNodes(root).some(n => (n['Join Filter'] ?? '').includes('fact_hash'));
}

function hasFactHashJoinOrIndexKey(root: PlanNode): boolean {
  return collectNodes(root).some(n => {
    const keyCond = [n['Hash Cond'], n['Merge Cond'], n['Index Cond']].filter(Boolean).join(' ');
    return keyCond.includes('fact_hash');
  });
}

const SOURCE = 'withdrawal-plan-11477';
const SUBJECT_ALICE = 'people/alice-example';
const SUBJECT_BOB = 'people/bob-example';

const LEGACY_WITHDRAWAL_DATES_SQL = `WITH incoming AS MATERIALIZED (
  SELECT i.visibility, gbrain_fact_fingerprint(i.claim) AS fp, gbrain_fact_fingerprint_v1(i.claim) AS fp_v1, i.row_num
  FROM jsonb_to_recordset($2::text::jsonb) AS i(row_num integer,claim text,visibility text)
)
SELECT incoming.row_num, min(w.withdrawn_at)::text AS withdrawn_at FROM incoming
JOIN fact_withdrawals w ON w.source_id=$1 AND w.visibility=incoming.visibility
  AND w.fact_hash IN (incoming.fp,incoming.fp_v1)
  AND ($3::text IS NULL OR w.subject = '*' OR w.subject = $3::text)
GROUP BY incoming.row_num ORDER BY incoming.row_num`;

function makeFact(rowNum: number, claim: string, opts: { visibility?: 'world' | 'private'; active?: boolean; forgotten?: boolean; validUntil?: string; context?: string } = {}): ParsedFact {
  return {
    rowNum,
    claim,
    kind: 'fact',
    confidence: 1,
    visibility: opts.visibility ?? 'world',
    notability: 'medium',
    validFrom: '2026-01-01',
    validUntil: opts.validUntil,
    source: 'notes',
    context: opts.context,
    active: opts.active ?? true,
    forgotten: opts.forgotten,
  };
}

for (const backend of testBackends()) describe(`withdrawal lookup plan #11477 (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SOURCE]);

    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at)
       SELECT $1,
              CASE WHEN g <= 2000 THEN 'world' ELSE 'private' END,
              CASE WHEN g <= 1800 THEN '*' ELSE 'people/other-example-' || (g % 50) END,
              md5('noise-11477-' || g),
              '2026-01-01T00:00:00Z'::timestamptz + (g || ' seconds')::interval
         FROM generate_series(1, 2200) g
       ON CONFLICT DO NOTHING`,
      [SOURCE],
    );

    const insertWithdrawal = async (claim: string, opts: { visibility?: string; subject?: string; at?: string; legacy?: boolean } = {}) => {
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at)
         VALUES ($1, $2, $3, ${opts.legacy ? 'gbrain_fact_fingerprint_v1($4)' : 'gbrain_fact_fingerprint($4)'}, $5::timestamptz)
         ON CONFLICT DO NOTHING`,
        [SOURCE, opts.visibility ?? 'world', opts.subject ?? SUBJECT_ALICE, claim, opts.at ?? '2026-03-01T00:00:00Z'],
      );
    };

    await insertWithdrawal('Prefers asynchronous reviews', { subject: SUBJECT_ALICE, at: '2026-03-05T00:00:00Z' });
    await insertWithdrawal('prefers   asynchronous   REVIEWS', { subject: '*', at: '2026-02-10T00:00:00Z' });
    await insertWithdrawal('Works from Lisbon, Portugal!', { subject: SUBJECT_ALICE, at: '2026-02-01T00:00:00Z', legacy: true });
    await insertWithdrawal('Works from Lisbon, Portugal!', { subject: SUBJECT_ALICE, at: '2026-03-10T00:00:00Z', legacy: false });
    await insertWithdrawal('Legacy v1-only punctuation claim!', { subject: SUBJECT_ALICE, at: '2026-02-05T00:00:00Z', legacy: true });
    await insertWithdrawal('Has a private budget cap', { visibility: 'private', subject: SUBJECT_ALICE, at: '2026-02-15T00:00:00Z' });
    await insertWithdrawal('Private note never withdrawn privately', { visibility: 'world', subject: SUBJECT_ALICE, at: '2026-02-18T00:00:00Z' });
    await insertWithdrawal('Leads the hardware track', { visibility: 'world', subject: SUBJECT_BOB, at: '2026-02-20T00:00:00Z' });
    await insertWithdrawal('Previously retracted claim', { visibility: 'world', subject: SUBJECT_ALICE, at: '2026-01-15T00:00:00Z' });

    await engine.executeRaw(
      `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash)
       VALUES ($1, 'world', $2, gbrain_fact_fingerprint('Purged secret milestone'))
       ON CONFLICT DO NOTHING`,
      [SOURCE, SUBJECT_ALICE],
    );

    await engine.executeRaw('ANALYZE fact_withdrawals');
    await engine.executeRaw('ANALYZE fact_purges');
  }, 120_000);

  afterAll(async () => { await close?.(); }, 60_000);

  function buildTestFacts(): ParsedFact[] {
    const facts = Array.from({ length: 120 }, (_, i) => makeFact(i + 1, `Alice routine synthetic fact number ${i + 1}`));
    facts[2] = makeFact(3, 'Prefers asynchronous reviews');
    facts[5] = makeFact(6, 'Works from Lisbon, Portugal!');
    facts[8] = makeFact(9, 'Has a private budget cap', { visibility: 'private' });
    facts[10] = makeFact(11, 'Private note never withdrawn privately', { visibility: 'private' });
    facts[13] = makeFact(14, 'Leads the hardware track');
    facts[17] = makeFact(18, 'Previously retracted claim', { active: false, forgotten: true, validUntil: '2026-03-01', context: 'forgotten: memory withdrawn' });
    return facts;
  }

  test('withdrawalDates joins on fact_hash equality (no OR join filter) across analyzed, stale-stats, merge, nestloop and generic plans', async () => {
    const facts = buildTestFacts();
    const body = `# Alice Example\n\n## Facts\n\n${renderFactsTable(facts)}\n`;

    for (const subj of [SUBJECT_ALICE, undefined] as const) {
      const cap = captureEngine(engine);
      await preserveWithdrawnFenceRows(cap.proxy, SOURCE, body, subj);
      const wdStmt = cap.statements.find(s => s.sql.includes('fact_withdrawals') && s.sql.includes('withdrawn_at'));
      expect(wdStmt).toBeDefined();

      const defaultPlan = parseExplainJson(
        await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${wdStmt!.sql}`, wdStmt!.params),
      );
      expect(hasFactHashOrJoinFilter(defaultPlan)).toBe(false);
      expect(hasFactHashJoinOrIndexKey(defaultPlan)).toBe(true);

      const mergePlan = await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL enable_hashjoin = off');
        await tx.executeRaw('SET LOCAL enable_nestloop = off');
        return parseExplainJson(
          await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${wdStmt!.sql}`, wdStmt!.params),
        );
      });
      expect(hasFactHashOrJoinFilter(mergePlan)).toBe(false);
      expect(hasFactHashJoinOrIndexKey(mergePlan)).toBe(true);

      if (subj !== undefined) {
        const nlPlan = await engine.transaction(async tx => {
          await tx.executeRaw('SET LOCAL enable_hashjoin = off');
          await tx.executeRaw('SET LOCAL enable_mergejoin = off');
          return parseExplainJson(
            await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${wdStmt!.sql}`, wdStmt!.params),
          );
        });
        expect(hasFactHashOrJoinFilter(nlPlan)).toBe(false);
        const scan = collectNodes(nlPlan).find(n => n['Index Name'] === 'fact_withdrawals_pkey' || n['Index Name'] === FACT_WITHDRAWALS_HASH_INDEX.name);
        expect(scan).toBeDefined();
        expect(scan!['Index Cond']).toContain('source_id');
        expect(scan!['Index Cond']).toContain('visibility');
        expect(scan!['Index Cond']).toContain('fact_hash');
        // One indexable condition on the subject, wherever the planner checks it; an OR over it would match no index.
        expect(scan!['Index Name'] === 'fact_withdrawals_pkey' ? scan!['Index Cond'] : `${scan!['Index Cond']} ${scan!['Filter']}`).toContain('(subject = ANY (');
      }

      if (backend === 'postgres') {
        const pgVer = Number((await engine.executeRaw<{ server_version_num: string }>('SHOW server_version_num'))[0]?.server_version_num ?? 0);
        if (pgVer >= 160000) {
          const genericPlan = parseExplainJson(
            await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${wdStmt!.sql}`),
          );
          expect(hasFactHashOrJoinFilter(genericPlan)).toBe(false);
          expect(hasFactHashJoinOrIndexKey(genericPlan)).toBe(true);
        }

        await engine.executeRaw("DELETE FROM pg_statistic WHERE starelid = 'fact_withdrawals'::regclass");
        try {
          const stalePlan = parseExplainJson(
            await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${wdStmt!.sql}`, wdStmt!.params),
          );
          expect(hasFactHashOrJoinFilter(stalePlan)).toBe(false);
          expect(hasFactHashJoinOrIndexKey(stalePlan)).toBe(true);
        } finally {
          await engine.executeRaw('ANALYZE fact_withdrawals');
        }
      }
    }
  });

  test('ambiguousFenceMatchesWithdrawal joins on fact_hash equality (no OR join filter)', async () => {
    const malformedNoMatch = `# Alice Example\n\n<!--- gbrain:facts:begin -->\n`
      + '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
      + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n'
      + Array.from({ length: 40 }, (_, i) => `| ${i + 1} | Unmatched malformed claim ${i + 1} | fact | 1.0 | ${i % 3 === 0 ? '' : 'world'} | medium | 2026-01-01 |  | notes |  |`).join('\n')
      + '\n';

    for (const subj of [SUBJECT_ALICE, undefined] as const) {
      const cap = captureEngine(engine);
      await expect(assertPreparedFactWithdrawals(cap.proxy, SOURCE, malformedNoMatch, '', subj)).resolves.toBeUndefined();
      const ambStmt = cap.statements.find(s => s.sql.includes('fact_withdrawals') && s.sql.includes('fact_purges'));
      expect(ambStmt).toBeDefined();

      const plan = parseExplainJson(
        await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${ambStmt!.sql}`, ambStmt!.params),
      );
      expect(hasFactHashOrJoinFilter(plan)).toBe(false);
      expect(hasFactHashJoinOrIndexKey(plan)).toBe(true);

      if (backend === 'postgres') {
        const pgVer = Number((await engine.executeRaw<{ server_version_num: string }>('SHOW server_version_num'))[0]?.server_version_num ?? 0);
        if (pgVer >= 160000) {
          const genericPlan = parseExplainJson(
            await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${ambStmt!.sql}`),
          );
          expect(hasFactHashOrJoinFilter(genericPlan)).toBe(false);
          expect(hasFactHashJoinOrIndexKey(genericPlan)).toBe(true);
        }
      }
    }
  });

  test('result equivalence against legacy OR query across v2/v1 hashes, earliest date, visibility, subject, struck rows, and empty fences', async () => {
    const facts = buildTestFacts();
    const body = `# Alice Example\n\n## Facts\n\n${renderFactsTable(facts)}\n`;
    const batchJson = JSON.stringify(facts.map(f => ({ row_num: f.rowNum, claim: f.claim, visibility: f.visibility })));

    for (const subj of [SUBJECT_ALICE, SUBJECT_BOB, null] as const) {
      const legacyRows = await engine.executeRaw<{ row_num: number; withdrawn_at: string }>(
        LEGACY_WITHDRAWAL_DATES_SQL,
        [SOURCE, batchJson, subj],
      );
      const expected = legacyRows.map(r => [Number(r.row_num), new Date(r.withdrawn_at).toISOString().slice(0, 10)]);

      const overlaid = parseFactsFence(await preserveWithdrawnFenceRows(engine, SOURCE, body, subj ?? undefined)).facts;
      const actual = overlaid.filter(f => !f.active).map(f => [f.rowNum, f.validUntil]);
      if (subj === SUBJECT_ALICE) {
        expect(expected).toEqual([[3, '2026-02-10'], [6, '2026-02-01'], [9, '2026-02-15'], [18, '2026-01-15']]);
        expect(actual).toEqual([[3, '2026-02-10'], [6, '2026-02-01'], [9, '2026-02-15'], [18, '2026-01-15']]);
      } else if (subj === SUBJECT_BOB) {
        expect(expected).toEqual([[3, '2026-02-10'], [14, '2026-02-20']]);
        expect(actual).toEqual([[3, '2026-02-10'], [14, '2026-02-20'], [18, '2026-03-01']]);
      } else {
        expect(expected).toEqual([[3, '2026-02-10'], [6, '2026-02-01'], [9, '2026-02-15'], [14, '2026-02-20'], [18, '2026-01-15']]);
        expect(actual).toEqual(expected);
      }
      const cap = captureEngine(engine);
      await preserveWithdrawnFenceRows(cap.proxy, SOURCE, body, subj ?? undefined);
      const wdStmt = cap.statements.find(s => s.sql.includes('fact_withdrawals') && s.sql.includes('withdrawn_at'))!;
      const newRows = await engine.executeRaw<{ row_num: number; withdrawn_at: string }>(`${wdStmt.sql} ORDER BY 1`, wdStmt.params);
      expect(newRows).toEqual(legacyRows);
    }

    const plainBody = '# Plain Page\n\nNo facts fence here.\n';
    expect(await preserveWithdrawnFenceRows(engine, SOURCE, plainBody, SUBJECT_ALICE)).toBe(plainBody);
    const cleanFacts = [makeFact(1, 'Never withdrawn synthetic claim')];
    const cleanBody = `# Clean Page\n\n## Facts\n\n${renderFactsTable(cleanFacts)}\n`;
    expect(await preserveWithdrawnFenceRows(engine, SOURCE, cleanBody, SUBJECT_ALICE)).toBe(cleanBody);
  });

  test('assertPreparedFactWithdrawals enforces malformed-fence withdrawal, v1, null-visibility, subject and purge semantics within 5s transaction timeout', async () => {
    const malformed = (claim: string, visibility: string) => `# Alice Example\n\n<!--- gbrain:facts:begin -->\n`
      + '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
      + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n'
      + `| 1 | ${claim} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | notes |  |\n`;

    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Prefers asynchronous reviews', 'world'), '', SUBJECT_ALICE))
      .rejects.toMatchObject({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence' });
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Legacy v1-only punctuation claim!', 'world'), '', SUBJECT_ALICE))
      .rejects.toMatchObject({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence' });
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Has a private budget cap', 'unknown'), '', SUBJECT_ALICE))
      .rejects.toMatchObject({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence' });
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Purged secret milestone', 'world'), '', SUBJECT_ALICE))
      .rejects.toMatchObject({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence' });
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Has a private budget cap', 'world'), '', SUBJECT_ALICE))
      .resolves.toBeUndefined();
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Leads the hardware track', 'world'), '', SUBJECT_ALICE))
      .resolves.toBeUndefined();
    await expect(assertPreparedFactWithdrawals(engine, SOURCE, malformed('Leads the hardware track', 'world'), '', undefined))
      .rejects.toMatchObject({ code: 'invalid_params', canonical: 'invalid_fence', reason: 'withdrawn_claim_in_malformed_fence' });

    const cleanLarge = Array.from({ length: 400 }, (_, i) => makeFact(i + 1, `Unwithdrawn large fence fact ${i + 1}`));
    const cleanBody = `# Alice Example\n\n## Facts\n\n${renderFactsTable(cleanLarge)}\n`;
    await engine.transaction(async tx => {
      if (backend === 'postgres') await tx.executeRaw("SELECT set_config('statement_timeout', '5s', true)");
      await assertPreparedFactWithdrawals(tx, SOURCE, cleanBody, '', SUBJECT_ALICE);
    });
  });
});
