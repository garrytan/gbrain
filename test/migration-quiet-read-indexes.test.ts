/**
 * v367: three indexes for background reads that went through rows they did not want. Before a page save drops an
 * automatic fact it asks which facts a `remember` answered with, and which stored versions of the page held a facts
 * fence; the list of refused writes and the writer's recent failures look for the few requests that went wrong.
 *
 * The migration is found by its name, never by its number: the number is confirmed at landing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { rememberedIds } from '../src/core/facts/filed-facts.ts';
import { factsFenceHeld } from '../src/core/generations/fence-evidence.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { MIGRATIONS } from '../src/core/schema-migrations/registry.generated.ts';
import { QUIET_READ_INDEXES } from '../src/core/schema-migrations/v367-quiet-read-indexes.ts';
import { readRequestIndexStates } from '../src/core/persistence/checkpoint-validation.ts';
import { readWriterDiagnostics } from '../src/core/persistence/diagnostics.ts';
import { PERSISTENCE_REFUSED_INDEX, PERSISTENCE_REMEMBERED_FACT_INDEX, PERSISTENCE_REQUEST_ONLINE_INDEXES, PERSISTENCE_SCHEMA_STATEMENTS } from '../src/core/persistence/schema.ts';
import { DRIFT_REFUSAL_SQL, GUARD_REFUSAL_SQL } from '../src/core/persistence/terminal-classify.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const migration = MIGRATIONS.find(m => m.name === 'quiet_read_indexes')!;
const NAMES = QUIET_READ_INDEXES.map(index => index.name);
interface Plan { 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; Plans?: Plan[] }
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

test('the migration builds three partial indexes outside a transaction, and doctor and repair know the two on requests', () => {
  expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
  expect(migration.version).toBeLessThanOrEqual(LATEST_SCHEMA_VERSION);
  for (const index of QUIET_READ_INDEXES) {
    expect(index.sql).toMatch(/^CREATE INDEX IF NOT EXISTS \w+\n {2}ON \w+\(.*\) WHERE /);
    expect(PERSISTENCE_SCHEMA_STATEMENTS.some(sql => sql.includes(index.name))).toBe(false);
  }
  for (const index of [PERSISTENCE_REMEMBERED_FACT_INDEX, PERSISTENCE_REFUSED_INDEX]) expect(PERSISTENCE_REQUEST_ONLINE_INDEXES.map(i => i.name)).toContain(index.name);
});

test('it stays unrecorded while another session builds one of them', async () => {
  const engine = { kind: 'postgres', executeRaw: async (sql: string) => sql.includes('pg_stat_progress_create_index') ? [{ valid: false, building: true }] : [] } as unknown as BrainEngine;
  await expect(migration.handler!(engine)).rejects.toThrow(`${NAMES[0]} is being built by another session`);
});

for (const backend of testBackends()) describe(`the reads with and without their index (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const states = async () => (await engine.executeRaw<{ name: string; oid: string | null; valid: boolean | null }>(
    'SELECT n AS name,i.indexrelid::text AS oid,i.indisvalid AS valid FROM unnest($1::text[]) WITH ORDINALITY u(n,o) LEFT JOIN pg_index i ON i.indexrelid=to_regclass(n) ORDER BY o', [NAMES]));
  const drop = async () => { for (const name of NAMES) await engine.executeRaw(`DROP INDEX IF EXISTS ${name}`); };
  const sent: Array<[string, unknown[]]> = [];
  const watched = () => new Proxy(engine, { get: (target, key) => key === 'executeRaw' ? (sql: string, params: unknown[] = []) => { sent.push([sql, params]); return target.executeRaw(sql, params); } : Reflect.get(target, key, target) });
  const refused = `SELECT r.request_id::text AS id FROM persistence_requests r WHERE r.source_id=ANY($1::text[]) AND NOT r.compacted AND r.intent IS NOT NULL AND (${GUARD_REFUSAL_SQL('r')} OR ${DRIFT_REFUSAL_SQL('r')}) ORDER BY r.sequence`;
  /** The answers of the four reads. */
  const answers = async () => {
    sent.length = 0;
    const rows = [1, 2, 3].map(n => ({ id: n, row_num: n, fact: `Fact ${n}`, visibility: 'world' }));
    const held = await factsFenceHeld(watched(), { sourceId: 'default', slug: 'page/1', rows });
    return { remembered: [...await rememberedIds(watched(), 'default', [2, 4, 6, 7])].sort(), held: [...held.held].sort(), complete: held.complete,
      failures: (await readWriterDiagnostics(watched())).recent_failures, refused: await watched().executeRaw(refused, [['default']]) };
  };
  /** The index used on `table` by the sent statement that contains `part`, and the rows of the table it went through. */
  const read = async (part: string, table: string) => {
    const [sql, params] = sent.findLast(([text]) => text.includes(part))!;
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': string | Array<{ Plan: Plan }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const plan = (typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) as Array<{ Plan: Plan }> : row!['QUERY PLAN'])[0]!.Plan;
    const all = nodes(plan), on = all.filter(node => node['Relation Name'] === table);
    return { indexes: all.flatMap(node => node['Index Name'] ?? []), rows: on.reduce((sum, node) => sum + (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'], 0) };
  };

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    // 20,000 finished writes; every 100th is a `remember` that answered with a fact, and nine went wrong long ago.
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,intent,authority,intent_bytes,terminal_reservation,state,outcome,error_code,error_message,error_detail,created_at,completed_at)
      SELECT 'local_cli','seed',gen_random_uuid(),CASE WHEN g%100=0 THEN 'remember' ELSE 'put_page' END,'default',(SELECT incarnation FROM sources WHERE id='default'),'page/'||g,'d','{}','{}',1,64,
        CASE WHEN g<=6 THEN 'failed' WHEN g<=9 THEN 'conflict' ELSE 'committed' END,CASE WHEN g%100=0 THEN jsonb_build_object('id',g/100) END,
        CASE WHEN g<=3 THEN 'writer_coordinator_required' WHEN g<=6 THEN 'internal' WHEN g<=9 THEN 'source_changed' END,CASE WHEN g<=9 THEN 'refused' END,
        CASE WHEN g BETWEEN 2 AND 8 THEN jsonb_build_object('step','write','n',g) END,now()-interval '9 days',now()-interval '9 days'
      FROM generate_series(1,20000) g`);
    // 400 versions of one page; three of them held a facts fence, one in its timeline. Another page's versions never count.
    await engine.executeRaw("INSERT INTO pages (id,source_id,slug,type,title,compiled_truth) SELECT g,'default','page/'||g,'note','P'||g,'x' FROM generate_series(1,40) g");
    const fence = (n: number) => ['<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|---|---|---|---|---|---|---|---|---|',
      `| ${n} | Fact ${n} | fact | 1.0 | world | medium | 2026-01-01 |  | notes |  |`, '<!--- gbrain:facts:end -->'].join('\n');
    await engine.executeRaw(`INSERT INTO page_versions (page_id,compiled_truth,timeline) SELECT 1+g%40,CASE g WHEN 40 THEN $1 WHEN 81 THEN $3 ELSE repeat('text ',400)||g END,CASE g WHEN 4000 THEN $2 END FROM generate_series(1,16000) g`, [fence(1), fence(2), fence(3)]);
    await engine.executeRaw('ANALYZE');
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('the migration leaves valid indexes alone, builds missing ones, and builds an unfinished one again', async () => {
    const first = await states();
    expect(first.map(index => index.valid)).toEqual([true, true, true]);
    await migration.handler!(engine);
    expect(await states()).toEqual(first);
    await engine.executeRaw(`DROP INDEX ${NAMES[1]}`);
    await migration.handler!(engine);
    const second = await states();
    expect(second.map(index => index.valid)).toEqual([true, true, true]);
    expect([second[0], second[2]]).toEqual([first[0], first[2]]);
    if (backend === 'postgres') {
      await engine.executeRaw('UPDATE pg_index SET indisvalid=false WHERE indexrelid=to_regclass($1)', [NAMES[2]]);
      await migration.handler!(engine);
      const third = await states();
      expect(third.map(index => index.valid)).toEqual([true, true, true]);
      expect(third[2]!.oid).not.toBe(second[2]!.oid);
    }
    expect((await readRequestIndexStates(engine, QUIET_READ_INDEXES.slice(0, 2))).map(row => row.state)).toEqual(['valid', 'valid']);
  }, 120_000);

  test('each read gives the same answer with and without its index, and goes through the rows it wants', async () => {
    const answer = await answers();
    expect(answer.remembered).toEqual([2, 4, 6, 7]);
    expect(answer.held).toEqual([1, 2]);
    expect(answer.failures.map(row => (row.error_detail as { n: number }).n)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(answer.refused).toHaveLength(6);
    const reads = [["r.operation = 'remember'", 'persistence_requests', NAMES[0]!, 20], ['error_detail IS NOT NULL', 'persistence_requests', NAMES[1]!, 20],
      ['NOT r.compacted', 'persistence_requests', NAMES[1]!, 20], ['strpos(v.compiled_truth', 'page_versions', NAMES[2]!, 5]] as const;
    for (const [part, table, index, most] of reads) {
      const plan = await read(part, table);
      expect({ part, uses: plan.indexes.includes(index), few: plan.rows <= most }).toEqual({ part, uses: true, few: true });
    }
    await drop();
    expect(await answers()).toEqual(answer);
    await migration.handler!(engine);
  }, 120_000);
});
