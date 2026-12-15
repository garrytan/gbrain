/**
 * The tier keeper of a fence append (src/core/trust/fence-append.ts `withPageTierKept`) reads and restores the page
 * trust through two typed members (src/core/engine-sql/fence-append-trust.ts). On PGLite and Postgres those members
 * send the statements and binds the keeper sent through `executeRaw` before they were members. A drift here changes a
 * query plan or a result on one engine alone, which parity cannot see.
 *
 * Protects: the live by-key read, the by-id read and the restore UPDATE equal the old raw statements byte for byte,
 * in the same order, with the same binds (the origin as JSON text, null when there is none), and nothing is restored
 * when the tier and origin did not change. Fails when a member reorders a clause, renumbers a placeholder, drops the
 * `deleted_at IS NULL` filter or the `::text::jsonb` cast, or binds a value differently. Postgres runs on the recording
 * fake (no database); PGLite runs a real engine with `executeRaw` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { withPageTierKept } from '../src/core/trust/fence-append.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const OLD_BY_KEY = 'SELECT id, trust_tier, write_origin FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL';
const OLD_BY_ID = 'SELECT id, trust_tier, write_origin FROM pages WHERE id=$1';
const OLD_RESTORE = 'UPDATE pages SET trust_tier=$2, write_origin=$3::text::jsonb WHERE id=$1';
const OLD = new Set([OLD_BY_KEY, OLD_BY_ID, OLD_RESTORE]);

function recordingPostgres(after: { trust_tier: string; write_origin: unknown }) {
  const fake = makeFakeSql(stmt => {
    if (stmt.text === OLD_BY_KEY) return [{ id: 7, trust_tier: 'operator_curated', write_origin: { channel: 'cli:put' } }];
    if (stmt.text === OLD_BY_ID) return [{ id: 7, ...after }];
    return undefined;
  });
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, pageStatements: () => fake.statements().filter(s => / pages /.test(s.text)).map(s => ({ text: s.text, params: s.params })) };
}

test('Postgres: the keeper sends the old by-key read, by-id read and restore', async () => {
  const { engine, pageStatements } = recordingPostgres({ trust_tier: 'agent_written', write_origin: { channel: 'mcp:remember' } });
  await withPageTierKept(engine, { sourceId: 'src-a', slug: 'people/a-example' }, async () => 'written');
  expect(pageStatements()).toEqual([
    { text: OLD_BY_KEY, params: ['src-a', 'people/a-example'] },
    { text: OLD_BY_ID, params: [7] },
    { text: OLD_RESTORE, params: [7, 'operator_curated', '{"channel":"cli:put"}'] },
  ]);
});

test('Postgres: an unchanged tier and origin restore nothing', async () => {
  const { engine, pageStatements } = recordingPostgres({ trust_tier: 'operator_curated', write_origin: { channel: 'cli:put' } });
  await withPageTierKept(engine, { sourceId: 'src-a', slug: 'people/a-example' }, async () => 'written');
  expect(pageStatements().map(s => s.text)).toEqual([OLD_BY_KEY, OLD_BY_ID]);
});

let pglite: PGLiteEngine;
const sent: Array<{ text: string; params: unknown[] }> = [];
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

/** The engine with every `executeRaw` recorded, transactions included. */
function recorded(engine: BrainEngine): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      if (prop === 'executeRaw') return (text: string, params: unknown[] = []) => { sent.push({ text, params }); return next.executeRaw(text, params); };
      if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => next.transaction(tx => fn(wrap(tx)));
      const value = Reflect.get(next, prop, receiver);
      // Members run with the proxy as `this`, so the statements they send through `this.executeRaw` are recorded.
      return typeof value === 'function' ? (...args: unknown[]) => value.apply(receiver, args) : value;
    },
  });
  return wrap(engine);
}

test('PGLite: the keeper sends the old by-key read, by-id read and restore', async () => {
  const trust = (tier: 'operator_curated' | 'agent_written', channel: string) => ({ tier, origin: { channel } });
  await maintenanceTransaction(pglite, tx => tx.putPage('people/a-example', { type: 'person', title: 'A', compiled_truth: '# A\n\n- one\n' }, { sourceId: 'default' }),
    trust('operator_curated', 'cli:put'));
  const [page] = await pglite.executeRaw<{ id: number; write_origin: unknown }>(OLD_BY_KEY, ['default', 'people/a-example']);
  const engine = recorded(pglite);
  await maintenanceTransaction(engine, tx => withPageTierKept(tx, { sourceId: 'default', slug: 'people/a-example' },
    () => tx.refreshPageBody('people/a-example', 'default', '# A\n\n- one\n- two\n', '', 'stale')), trust('agent_written', 'mcp:remember'));
  expect(sent.filter(s => OLD.has(s.text))).toEqual([
    { text: OLD_BY_KEY, params: ['default', 'people/a-example'] },
    { text: OLD_BY_ID, params: [page!.id] },
    { text: OLD_RESTORE, params: [page!.id, 'operator_curated', JSON.stringify(page!.write_origin)] },
  ]);
  const [kept] = await pglite.executeRaw<{ trust_tier: string }>(OLD_BY_ID, [page!.id]);
  expect(kept!.trust_tier).toBe('operator_curated');
}, 60_000);
