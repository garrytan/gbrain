/**
 * Checkpoints and marks keep a page's id as text. The statements that go from such a record to its page must find the
 * page through its primary key and never read all pages: they run after a sync and on every upkeep pass. Each is held to
 * the effect of the text comparison it replaced (`p.id::text = …`), with ids no page has and texts that are no id.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { sweepPaidCalls } from '../src/core/ai/paid-call.ts';
import { listOwedFactsSql } from '../src/core/engine-sql/facts-owed.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { listHeldManagedAtoms } from '../src/core/persistence/atom-maintenance.ts';
import { DERIVED_ORIGIN_PARK_OP, OWED_PURGE_OP, pruneDerivedOriginParks, pruneOwedPurges, readDerivedOriginParks, readOwedPurges, releaseStaleHolds } from '../src/core/persistence/derived-origin-hold.ts';
import { backWithoutRecordsNotice } from '../src/core/persistence/moved-on.ts';
import { listIdentityDowngrades } from '../src/core/sync-identity-downgrades.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PAGES = 6_000;
const LOOKUPS: Record<string, (engine: BrainEngine) => Promise<unknown>> = {
  'the notice for a page that is back without its records': engine => backWithoutRecordsNotice(engine, 'default'),
  'the sweep of old checkpoints': engine => purgeStaleCheckpoints(engine),
  'the holds of a changed tombstone': releaseStaleHolds,
  'the owed purges': readOwedPurges,
  'the sweep of owed purges': pruneOwedPurges,
  'the parked origins': readDerivedOriginParks,
  'the sweep of parked origins': pruneDerivedOriginParks,
  'the sweep of paid calls': sweepPaidCalls,
  'the pages that are owed facts': engine => listOwedFactsSql(engine, 'default', 1000),
  'the renames that lost an identity': engine => listIdentityDowngrades(engine),
  'the held atom pages': engine => listHeldManagedAtoms(engine),
};

interface Plan { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; Plans?: Plan[] }
const pagesTouched = (plan: Plan): number => (plan['Relation Name'] === 'pages' ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0)) * plan['Actual Loops'] : 0)
  + (plan.Plans ?? []).reduce((sum, child) => sum + pagesTouched(child), 0);
const asText = (sql: string) => sql.replace(/(\w+)\.id ?= ?\(CASE WHEN (.+?) ~ '\^\[1-9\]\[0-9\]\{0,17\}\$' THEN \(.+?\)::bigint END\)/g, '$1.id::text = $2');

for (const backend of testBackends()) describe(`records that name a page by its id (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    // Pages 1 to 40 live, 41 to 80 deleted a month ago, the rest live.
    await engine.executeRaw(`INSERT INTO pages (id,source_id,slug,type,title,compiled_truth,content_hash,deleted_at)
      SELECT g,'default','p/'||g,'note','P','x','h'||g,CASE WHEN g BETWEEN 41 AND 80 THEN date_trunc('second',now())-interval '30 days' END FROM generate_series(1,$1::int) g`, [PAGES]);
    const names = `(SELECT g::text AS name,g FROM generate_series(1,80) g UNION ALL SELECT x,0 FROM unnest(ARRAY['0','007','-3','x','','999999','99999999999999999999']) x) n`;
    const record = (op: string, name: string, data: string) => engine.executeRaw(`INSERT INTO op_checkpoints (op,fingerprint,completed_keys,updated_at)
      SELECT $1,${name},jsonb_build_array(jsonb_build_object('source_id','default','incarnation',s.incarnation::text,${data})),now()-interval '90 days'
      FROM sources s CROSS JOIN ${names} LEFT JOIN pages p ON p.id=n.g WHERE s.id='default'`, [op]);
    const at = `'deleted_at',CASE WHEN n.g%3=0 THEN now() ELSE p.deleted_at END`, us = `'deleted_us',CASE WHEN n.g%3=0 THEN '5' ELSE floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text END`;
    await record('page-moved-on', 'n.name', `'to',CASE WHEN n.g%5=0 THEN n.name ELSE (n.g+20)::text END,${at}`);
    await record('sync-delete-tombstone', 'n.name', at);
    await record('phantom-redirect-tombstone', 'n.name', at);
    await record('sync-identity-downgrade', 'n.name', `'to','new.md','old_deleted_at',CASE WHEN n.g%3=0 THEN now() ELSE p.deleted_at END,'disposition',CASE WHEN n.g%7=0 THEN 'kept' END`);
    await record(OWED_PURGE_OP, 'n.name', `'page_id',n.g,${us},'request_id','r'`);
    await record(DERIVED_ORIGIN_PARK_OP, 'n.name', `'held_request_id','r','held_deleted_us',CASE WHEN n.g%3=0 THEN '5' ELSE floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text END`);
    await record('facts-owed', 'n.name', `'run','r','text','t','remote',false,'slug',n.name`);
    await record('managed-atoms', `'a'||n.name`, `'sourceId','default','held',true,'kind','page','failure','f','pageId',n.name,'contentHash',CASE WHEN n.g%3=0 THEN 'old' ELSE 'h'||n.g END`);
    await engine.executeRaw(`INSERT INTO model_batch_items (phase,source_id,origin_kind,origin_key,request_hash,state) SELECT 'chronicle','default','page',n.name,'q','asked' FROM ${names}`);
    await engine.executeRaw('ANALYZE');
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  async function undone<T>(work: (tx: BrainEngine) => Promise<T>): Promise<T> {
    let answer: { value: T } | undefined;
    const undo = new Error('undo');
    await engine.transaction(async tx => { answer = { value: await work(tx) }; throw undo; }).catch(error => { if (error !== undo) throw error; });
    return answer!.value;
  }
  const effect = (statements: ReadonlyArray<readonly [string, unknown[] | undefined]>) => undone(async tx => {
    const answers: unknown[] = [];
    for (const [sql, params] of statements) answers.push((await tx.executeRaw(sql, params)).map(row => JSON.stringify(row)).sort());
    return [answers, await tx.executeRaw('SELECT op,fingerprint,completed_keys FROM op_checkpoints ORDER BY op,fingerprint'), await tx.executeRaw('SELECT origin_key FROM model_batch_items ORDER BY origin_key')];
  });

  for (const [name, run] of Object.entries(LOOKUPS)) test(name, async () => {
    const sent: Array<readonly [string, unknown[] | undefined]> = [];
    await run(new Proxy(engine, { get(target, key) {
      if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => { sent.push([sql, params]); return []; };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }));
    const lookups = sent.filter(([sql]) => /\bpages\b/.test(sql));
    expect(lookups).not.toEqual([]);
    const before = lookups.map(([sql, params]) => [asText(sql), params] as const);
    expect(before.map(([sql]) => /\w\.id::text = /.test(sql) && !sql.includes('::bigint END)'))).toEqual(before.map(() => true));
    expect(await effect(lookups)).toEqual(await effect(before));
    const touched = await undone(async tx => {
      let rows = 0;
      for (const [sql, params] of lookups) {
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': string | Array<{ Plan: Plan }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
        rows += pagesTouched((typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) as Array<{ Plan: Plan }> : row!['QUERY PLAN'])[0]!.Plan);
      }
      return rows;
    });
    expect(touched).toBeLessThan(PAGES / 10);
  }, 60_000);
});
