/**
 * v361: the withdrawal and purge ledgers keep a claim's signs. What was forgotten or purged before the upgrade stays so in
 * both spellings, a brain whose schema is replayed keeps its signed rows, and the SQL and JS readings of the signs agree.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimMarks } from '../src/core/facts/claim-marks.ts';
import { MIGRATIONS } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v321 } from '../src/core/schema-migrations/v321-unbacked-entity-keys-guards.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const [NEGATIVE, POSITIVE] = ['Operating margin was -12% in 2026', 'Operating margin was 12% in 2026'];
const LEDGERS = { fact_withdrawals: 'source_id, visibility, subject, fact_hash', fact_purges: 'source_id, visibility, subject, fact_hash', take_purges: 'source_id, subject, claim_hash' } as const;

for (const backend of testBackends()) describe(`v361 fact ledger marks (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, pageId: number;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    pageId = Number((await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'A synthetic company.', timeline: '', frontmatter: {} })).id);
  }, 180_000);
  afterAll(async () => { await close?.(); }, 60_000);

  /** The ledgers as a brain at `version` has them. */
  async function rewind(version: number) {
    await engine.executeRaw('DROP TRIGGER IF EXISTS fact_withdrawals_mark_unmarked ON fact_withdrawals');
    await engine.executeRaw('DROP FUNCTION IF EXISTS gbrain_mark_unmarked_withdrawal()');
    for (const [table, key] of Object.entries(LEDGERS)) {
      await engine.executeRaw(`DELETE FROM ${table}`);
      await engine.executeRaw(`ALTER TABLE ${table} DROP COLUMN IF EXISTS marks CASCADE`);
      await engine.executeRaw(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey PRIMARY KEY (${key})`);
    }
    // The four guards as they were: the same bodies without the signs.
    for (const { name, body } of await engine.executeRaw<{ name: string; body: string }>(`SELECT p.proname AS name, pg_get_functiondef(p.oid) AS body FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND strpos(p.prosrc, 'gbrain_fact_marks(') > 0`)) {
      const older = body.replace(/\((\w+)\.marks = '\*' OR \1\.marks = gbrain_fact_marks\([\w.]+\)\)/g, 'true');
      expect([name, older.includes('marks')]).toEqual([name, false]);
      await engine.executeRaw(older);
    }
    await engine.executeRaw('DROP FUNCTION gbrain_fact_marks(text)');
    await engine.setConfig('version', String(version));
  }
  const ledger = async (table: keyof typeof LEDGERS) => (await engine.executeRaw<{ marks: string }>(`SELECT marks FROM ${table} ORDER BY marks`)).map(r => r.marks);
  const insertFact = (fact: string) => engine.executeRaw<{ expired: boolean }>(`INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug) VALUES ('default', $1, 'fact', 'world', 'test', 'companies/acme-example')
    RETURNING expired_at IS NOT NULL AS expired`, [fact]);
  const insertTake = (claim: string, n: number) => engine.executeRaw(`INSERT INTO takes(page_id, row_num, claim, kind, holder, weight) VALUES ($1, $2, $3, 'take', 'world', 0.5)`, [pageId, n, claim]);

  // v320 is before the migrations that re-create the guards (v321, v350) with the current body, which reads the new column.
  for (const from of [320, 360]) test(`a brain at v${from} keeps every forget and purge for both spellings`, async () => {
    await engine.executeRaw('DELETE FROM facts');
    await rewind(from);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', 'companies/acme-example', gbrain_fact_fingerprint($1))`, [NEGATIVE]);
    await engine.executeRaw(`INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))`, ['The loss was -$5 per seat']);
    await engine.executeRaw(`INSERT INTO take_purges(source_id, subject, claim_hash) VALUES ('default', '*', gbrain_fact_fingerprint($1))`, ['The loss was -$5 per seat']);
    await engine.initSchema();
    expect([await ledger('fact_withdrawals'), await ledger('fact_purges'), await ledger('take_purges')]).toEqual([['*'], ['*'], ['*']]);
    for (const claim of [NEGATIVE, POSITIVE]) expect((await insertFact(claim))[0]!.expired).toBe(true);
    for (const [i, claim] of ['The loss was -$5 per seat', 'The loss was $5 per seat'].entries()) {
      await expect(insertFact(claim)).rejects.toThrow('purged_content');
      await expect(insertTake(claim, i + 1)).rejects.toThrow('purged_content');
    }
    for (const table of Object.keys(LEDGERS)) expect((await engine.executeRaw<{ name: string; keyed: boolean }>(`SELECT c.conname AS name, bool_or(a.attname = 'marks') AS keyed
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.conrelid = $1::regclass AND c.contype = 'p' GROUP BY 1`, [table]))).toEqual([{ name: `${table}_pkey`, keyed: true }]);
  }, 180_000);

  test('signed rows cover one spelling each, and replaying the older migrations neither fails nor widens them', async () => {
    for (const table of ['facts', 'takes', ...Object.keys(LEDGERS)]) await engine.executeRaw(`DELETE FROM ${table}`);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash, marks) SELECT 'default', 'world', 'companies/acme-example', gbrain_fact_fingerprint(c), gbrain_fact_marks(c) FROM unnest($1::text[]) c`, [[NEGATIVE, 'The partner discount is $20', 'The partner discount is 20%']]);
    await engine.executeRaw(`INSERT INTO take_purges(source_id, subject, claim_hash, marks) VALUES ('default', '*', gbrain_fact_fingerprint($1), gbrain_fact_marks($1))`, [NEGATIVE]);
    await insertTake(POSITIVE, 1);
    await expect(insertTake(NEGATIVE, 2)).rejects.toThrow('purged_content');
    // A forgotten row as `forget` leaves it, beside the kept one: v148 reads that context to rebuild the ledger.
    await engine.executeRaw(`INSERT INTO facts(source_id, fact, kind, visibility, source, entity_slug, context, expired_at) VALUES ('default', $1, 'fact', 'world', 'test', 'companies/acme-example', 'forgotten: by the user', now())`, [NEGATIVE]);
    expect((await insertFact(POSITIVE))[0]!.expired).toBe(false);
    const before = await engine.executeRaw('SELECT subject, fact_hash, marks FROM fact_withdrawals ORDER BY 1, 2, 3');
    expect(before).toHaveLength(3);
    for (const version of [148, 169, 174, 228, 264, 361]) {
      const migration = MIGRATIONS.find(m => m.version === version)!;
      await engine.transaction(tx => tx.runMigration(version, migration.sql));
      await migration.handler?.(engine);
    }
    await v321.handler!(engine);
    expect(await engine.executeRaw('SELECT subject, fact_hash, marks FROM fact_withdrawals ORDER BY 1, 2, 3')).toEqual(before);
    expect(await engine.executeRaw('SELECT fact FROM facts WHERE expired_at IS NULL')).toEqual([{ fact: POSITIVE }]);
    expect((await insertFact(NEGATIVE))[0]!.expired).toBe(true);
  }, 120_000);

  test('the database reads the signs of a claim as gbrain does', async () => {
    const claims = readFileSync(join(import.meta.dir, 'fixtures/facts/close-pairs.tsv'), 'utf8').split(/[\n\t]/).filter(Boolean);
    const parts = ['-', '\u2013', '~', '5', '12', '%', '$', '\u20ac', 'USD', ' ', '  ', '(', ')', 'a', 'BBB', '\u00e9', '\u4e2d', '<', '>', '=', '!', ',', '.', '/', ':', '*', '^', "'", '"', '\u2019', '\u201d', '\ud83d\udd3b', '\u00a0', 'x', '\u00b2', '\u3000', '\n', '+', '#', '\u2014', '\u2212', '_', '\u0301'];
    let seed = 7;
    const next = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return (seed >> 8) % n; };
    for (let i = 0; i < 4_000; i++) claims.push(Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join(''));
    const rows = await engine.executeRaw<{ claim: string; marks: string }>('SELECT c AS claim, gbrain_fact_marks(c) AS marks FROM unnest($1::text[]) c', [claims]);
    expect(rows.length).toBe(claims.length);
    expect(rows.filter(r => r.marks !== claimMarks(r.claim)).slice(0, 5)).toEqual([]);
    expect(rows.filter(r => r.marks !== '').length).toBeGreaterThan(1_000);
    expect(rows.some(r => r.marks === '*')).toBe(false);
  }, 60_000);
});
