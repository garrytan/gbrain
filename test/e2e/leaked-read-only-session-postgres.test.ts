/**
 * Writes over a pooled server connection another client left read-only (#7183 follow-up).
 *
 * A transaction-mode pooler that keeps session state (Supavisor) hands gbrain a server connection on which some client
 * ran a plain `SET default_transaction_read_only = on`. #7183 protected `executeRaw` and transactions; the typed members
 * on `engineSql` and the tagged templates on the pool were still refused (25006), and several callers then reported
 * success: a code import without its call graph (skipped as unchanged ever after), a maintenance pass without its
 * stamp, a judge failure whose wait was lost. One shared connection makes every statement land on the read-only one.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import type { CycleOpts, CycleReport } from '../../src/core/cycle.ts';
import { GradeParseBackoff, JudgeParseError } from '../../src/core/cycle/grade-takes-backoff.ts';
import { enrichEntity } from '../../src/core/enrichment-service.ts';
import { importCodeFile } from '../../src/core/import-file.ts';
import { makeAutopilotGlobalMaintenanceHandler } from '../../src/core/minions/handlers/autopilot-global-maintenance.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { startSessionLeakingPooler } from '../helpers/session-leaking-pooler.ts';

const adminUrl = process.env.GBRAIN_PGBOUNCER_DIRECT_URL || process.env.DATABASE_URL;
const describeDb = adminUrl ? describe : describe.skip;

let database = '';
let admin: ReturnType<typeof postgres>;
/** Reads what was stored, on a connection of its own. */
let direct: PostgresEngine;
let pooler: Awaited<ReturnType<typeof startSessionLeakingPooler>>;
let engine: PostgresEngine;

const count = async (sql: string, params: unknown[] = []) => Number((await direct.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params))[0]!.n);
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `body of ${title}` });

/** Another client's plain SET through the pooler. */
async function leak(setting: string): Promise<void> {
  const other = postgres(pooler.url, { max: 1, prepare: false, onnotice: () => undefined });
  await other.unsafe(setting);
  await other.end();
}

beforeAll(async () => {
  if (!adminUrl) return;
  assertSafeE2eDatabaseUrl(adminUrl);
  database = `gbrain_test_leaked_ro_${randomUUID().replaceAll('-', '')}`;
  admin = postgres(adminUrl, { max: 1, prepare: false, onnotice: () => undefined });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  url.search = '';
  direct = new PostgresEngine();
  await direct.connect({ database_url: url.toString(), poolSize: 2 });
  await direct.initSchema();
  await direct.putPage('notes/a', note('a'));
  await direct.putPage('notes/b', note('b'));
  pooler = await startSessionLeakingPooler(url.toString());
  engine = new PostgresEngine();
  await engine.connect({ database_url: `${pooler.url}?prepare=false`, poolSize: 4 });
}, 180_000);

afterAll(async () => {
  if (!adminUrl) return;
  await engine?.disconnect();
  pooler?.close();
  await direct?.disconnect();
  try { if (database) await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); }
  finally { await admin?.end(); }
});

describeDb('writes on a pooled connection another client left read-only', () => {
  beforeEach(() => leak('SET default_transaction_read_only = on'));
  afterEach(() => leak('RESET ALL'));

  test('precondition: gbrain borrows the read-only connection', async () => {
    const [row] = await engine.executeRaw<{ v: string }>("SELECT current_setting('default_transaction_read_only') AS v");
    expect(row!.v).toBe('on');
  });

  const writes: Array<[string, () => Promise<unknown>, () => Promise<unknown>, unknown]> = [
    ['setConfig', () => engine.setConfig('leak.a', '1'), () => direct.getConfig('leak.a'), '1'],
    ['unsetConfig', () => engine.unsetConfig('leak.a'), () => direct.getConfig('leak.a'), null],
    ['addLink', () => engine.addLink('notes/a', 'notes/b', 'ctx'), () => count('links'), 1],
    ['addTimelineEntry', () => engine.addTimelineEntry('notes/a', { date: '2026-01-01', source: 's', summary: 'x', detail: '' }), () => count('timeline_entries'), 1],
    ['logIngest', () => engine.logIngest({ source_type: 's', source_ref: 'leak', pages_updated: [], summary: 'x' }), () => count("ingest_log WHERE source_ref = 'leak'"), 1],
    ['updateSourceConfig', () => engine.updateSourceConfig('default', { leak: 'x' }), () => count("sources WHERE id = 'default' AND config->>'leak' = 'x'"), 1],
    ['putRawData, unscoped', () => engine.putRawData('notes/a', 'one', { a: 1 }), () => count("raw_data WHERE source = 'one'"), 1],
    ['putRawData, scoped', () => engine.putRawData('notes/a', 'two', { a: 1 }, { sourceId: 'default' }), () => count("raw_data WHERE source = 'two'"), 1],
    ['putDreamVerdict', () => engine.putDreamVerdict('f.md', 'h', { worth_processing: true, reasons: ['r'], score: null, content_type: null, segments: [], entities: [], model: null, triage_version: null } as never), () => count('dream_verdicts'), 1],
    ['logEvalCaptureFailure', () => engine.logEvalCaptureFailure('other'), () => count('eval_capture_failures'), 1],
    ['mergeOntologyFact', () => engine.transaction(tx => tx.mergeOntologyFact({ entitySlug: 'people/alice-example', dimension: 'role', value: 'founder', source: 'notes/a', validFrom: '2026-01-01' })), () => count("facts WHERE dimension = 'role' AND valid_until IS NULL"), 1],
    ['mergeOntologyFact, superseding', () => engine.transaction(tx => tx.mergeOntologyFact({ entitySlug: 'people/alice-example', dimension: 'role', value: 'advisor', source: 'notes/b', validFrom: '2026-02-01' })), () => count("facts WHERE dimension = 'role' AND valid_until IS NULL"), 1],
    ['migrateFactsToCanonical', () => engine.migrateFactsToCanonical('notes/none', 'notes/a', 'default'), async () => null, null],
    ['softDeletePage', () => engine.softDeletePage('notes/b'), () => count("pages WHERE slug = 'notes/b' AND deleted_at IS NOT NULL"), 1],
  ];
  for (const [name, write, stored, expected] of writes) {
    test(`${name} is saved`, async () => {
      await write();
      expect(await stored()).toEqual(expected as never);
    });
  }

  test('an ontology fact outside a transaction is refused before anything is stored, never half saved', async () => {
    await expect(engine.mergeOntologyFact({ entitySlug: 'people/bob-example', dimension: 'role', value: 'founder', source: 'notes/a', validFrom: '2026-01-01' })).rejects.toMatchObject({ code: '25006' });
    expect(await count("facts WHERE entity_slug = 'people/bob-example'")).toBe(0);
  });

  test('writes with nothing to change are not refused', async () => {
    expect(await engine.sweepDreamVerdicts()).toBe(0);
    expect(await engine.sweepContradictionCache()).toBe(0);
    expect(await engine.deleteEvalCandidatesBefore(new Date(0))).toBe(0);
    await engine.deleteCodeEdgesForChunks([1]);
  });

  test('a migration batch is refused by name and never rerun: a COMMIT inside it would store the first part twice', async () => {
    await direct.executeRaw('CREATE TABLE leak_probe (id int)');
    await expect(engine.runMigration(0, 'SET TRANSACTION READ WRITE; INSERT INTO leak_probe VALUES (1); COMMIT; INSERT INTO leak_probe VALUES (2)')).rejects.toMatchObject({ code: '25006' });
    expect(await count('leak_probe')).toBe(1);
  });

  test('a code import stores the call graph with the page', async () => {
    const code = 'export function alpha() { return beta() + gamma(); }\n\nexport function beta() { return gamma(); }\n\nexport function gamma() { return 1; }\n';
    expect((await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true })).status).toBe('imported');
    expect(await count('code_edges_symbol')).toBe(3);
  });

  test('an enriched entity gets its link and timeline entry', async () => {
    const result = await enrichEntity(engine, { entityName: 'Alice Example', entityType: 'person', context: 'met', sourceSlug: 'notes/a' });
    expect(result).toMatchObject({ action: 'created', backlinkCreated: true, timelineAdded: true });
  });

  test('the wait before a paid grading retry is stored', async () => {
    const key = { takeId: 1, evidenceSig: 'e', judgeModelId: 'm', promptVersion: 'p' };
    const backoff = await GradeParseBackoff.load(engine);
    backoff.recordFailure(key, new JudgeParseError({ responseChars: 3 }));
    expect(await backoff.save(engine)).toBeNull();
    expect((await GradeParseBackoff.load(direct)).backoffUntil(key)).not.toBeNull();
  });

  test('a maintenance pass stores its progress and its stamp', async () => {
    const runCycle = async (_engine: unknown, opts: CycleOpts) => ({ schema_version: '1', timestamp: '', duration_ms: 1, status: 'ok', brain_dir: null, totals: {},
      phases: opts.phases!.map(phase => ({ phase, status: 'ok', duration_ms: 1, summary: '', details: {} })) }) as unknown as CycleReport;
    const result = await makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never })({ id: 1, attempts_made: 0,
      data: { repoPath: '/tmp' }, updateProgress: async () => undefined, log: async () => undefined } as never) as { status: string };
    expect(result.status).toBe('ok');
    expect(await direct.getConfig('autopilot.last_global_at')).not.toBeNull();
    expect(await direct.getConfig('autopilot.global_maintenance.progress')).not.toBeNull();
  });

  test('a transaction that asked to be read-only still refuses a write', async () => {
    await expect(engine.sql.begin('read only', tx => tx.unsafe("INSERT INTO config(key, value) VALUES ('leak.never', '1')")))
      .rejects.toMatchObject({ code: '25006' });
  });

  test('a write is not repeated after another error, and gbrain leaves the setting as it found it', async () => {
    await expect(engine.addLink('notes/a', 'notes/missing')).rejects.toThrow('notes/missing');
    await engine.setConfig('leak.b', '1');
    const [row] = await engine.executeRaw<{ v: string }>("SELECT current_setting('default_transaction_read_only') AS v");
    expect(row!.v).toBe('on');
  });
});

describeDb('a leaked statement_timeout', () => {
  afterEach(() => leak('RESET ALL'));

  test('stops a write with an error, and nothing is stored', async () => {
    await leak("SET statement_timeout = '200ms'");
    await expect(engine.executeRaw("INSERT INTO config(key, value) SELECT 'leak.slow', pg_sleep(2)::text")).rejects.toMatchObject({ code: '57014' });
    expect(await direct.getConfig('leak.slow')).toBeNull();
  });
});
