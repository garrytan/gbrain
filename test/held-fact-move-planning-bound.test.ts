/**
 * Part 7b (7.1): the held-fact move's planning view (held-fact-move.ts `planningView`) bounds every statement the planner
 * runs with the sync preparation deadline. On master the planner's reads were raw statements through that view; now the
 * eight typed members it calls (readHeldAccessState, listHeldMoveRows, listStruckHeldRows, readHeldRowVisibility,
 * readHeldConfigValue through getConfig, and 7a's heldMoveDue, heldEntityPageDeleted, heldTargetPageLive) run on the
 * view's bounded executor.
 *
 * Protects, for each member: through the view its statement reaches the engine's `executeRaw` with the deadline's signal and
 * a timeout inside the budget; a deadline already past rejects with PreparationDeadlineError before any statement; a
 * statement-timeout error maps to PreparationDeadlineError. planHeldMoves through the view reaches its members bounded.
 * `readHeldPageLocation` takes the caller's `{ timeoutMs }` as master's `reads` did.
 * Fails when a member bypasses the view: its statement then runs on the engine's own executor, which this test
 * records separately (nothing reaches the bounded `executeRaw`).
 * No database: a PostgresEngine on the recording fake.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PreparationDeadlineError } from '../src/core/persistence/bounded-reads.ts';
import { holdingPageFor, planHeldMoves, planningView } from '../src/core/facts/held-fact-move.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

type Rows = Record<string, unknown>[];
const BUDGET = 60_000;

/** A Postgres engine whose own executor records (the bypass) and whose `executeRaw` is the bounded path's target. */
function bench(answer: (sql: string) => Rows | Error = () => []) {
  const own = makeFakeSql();
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = own.sql;
  const bounded: Array<{ sql: string; opts: { timeoutMs?: number; signal?: AbortSignal } | undefined }> = [];
  spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, _params?: unknown[], opts?: { timeoutMs?: number; signal?: AbortSignal }) => {
    bounded.push({ sql, opts });
    const out = answer(sql);
    if (out instanceof Error) throw out;
    return out;
  }) as never);
  return { engine: engine as unknown as BrainEngine, bounded, own };
}

const MEMBERS: Array<{ name: string; call: (e: BrainEngine) => Promise<unknown>; text: RegExp }> = [
  { name: 'heldMoveDue', call: e => e.heldMoveDue('src'), text: /AS due/ },
  { name: 'heldEntityPageDeleted', call: e => e.heldEntityPageDeleted('src', 'people/a'), text: /deleted_at IS NOT NULL/ },
  { name: 'heldTargetPageLive', call: e => e.heldTargetPageLive('src', 'people/a'), text: /^SELECT 1 FROM pages WHERE source_id=\$1 AND slug=\$2 AND deleted_at IS NULL$/ },
  { name: 'readHeldAccessState', call: e => e.readHeldAccessState('src', 'people/a'), text: /gbrain_access_state_unreadable/ },
  { name: 'listHeldMoveRows', call: e => e.listHeldMoveRows('src'), text: /AS from_slug\s+FROM facts f/ },
  { name: 'listStruckHeldRows', call: e => e.listStruckHeldRows('src'), text: /DISTINCT ON \(f\.source_markdown_slug/ },
  { name: 'readHeldRowVisibility', call: e => e.readHeldRowVisibility('src', 'people/a'), text: /AS visible FROM pages p/ },
  { name: 'readHeldConfigValue (getConfig)', call: e => e.getConfig('sync.write_through'), text: /FROM config WHERE key = \$1/ },
];

describe('the held-move planning view bounds each typed member the planner calls', () => {
  for (const { name, call, text } of MEMBERS) {
    test(`${name}: its statement runs on the bounded executor with the deadline's signal and a timeout inside the budget`, async () => {
      const { engine, bounded, own } = bench();
      await call(planningView(engine, Date.now() + BUDGET));
      expect(bounded.filter(b => text.test(b.sql))).toHaveLength(1);
      const { opts } = bounded.find(b => text.test(b.sql))!;
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      expect(opts?.timeoutMs).toBeGreaterThan(0);
      expect(opts?.timeoutMs).toBeLessThanOrEqual(BUDGET);
      expect(own.statements().filter(s => text.test(s.text))).toEqual([]);
    });

    test(`${name}: a deadline already past rejects with PreparationDeadlineError before any statement`, async () => {
      const { engine, bounded, own } = bench();
      const error = await call(planningView(engine, Date.now() - 1)).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(PreparationDeadlineError);
      expect((error as PreparationDeadlineError).sqlstate).toBeNull();
      expect([bounded.length, own.statements().length]).toEqual([0, 0]);
    });

    test(`${name}: a statement timeout maps to PreparationDeadlineError`, async () => {
      const { engine } = bench(() => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
      const error = await call(planningView(engine, Date.now() + BUDGET)).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(PreparationDeadlineError);
      expect((error as PreparationDeadlineError).sqlstate).toBe('57014');
    });
  }

  test('planHeldMoves through the view reaches the held rows, the struck rows and the visibility read bounded, in master\'s order', async () => {
    const held = { id: 1, source_id: 'src', entity_slug: 'people/a', fact: 'A claim.', kind: 'fact', visibility: 'world', notability: 'medium', context: null, valid_from: null, valid_until: null,
      source: 'test', confidence: 1, claim_metric: null, claim_value: null, claim_unit: null, claim_period: null, attributed_to: null, page_exists: true, from_slug: 'memory/unattributed' };
    const { engine, bounded, own } = bench(sql =>
      /AS from_slug\s+FROM facts f/.test(sql) ? [held] : /DISTINCT ON/.test(sql) ? [] : /^SELECT 1 FROM pages/.test(sql) ? [{ '?column?': 1 }] : /AS visible/.test(sql) ? [{ visible: true }] : []);
    const plan = await planHeldMoves(planningView(engine, Date.now() + BUDGET), 'src');
    expect(plan.groups.map(g => [g.slug, g.kind, g.note])).toEqual([['people/a', 'page', 'moved to people/a']]);
    expect(bounded.map(b => b.sql.match(/AS from_slug\s+FROM facts f|DISTINCT ON|^SELECT 1 FROM pages|AS visible/)?.[0]?.replace(/\s+/g, ' '))).toEqual(
      ['AS from_slug FROM facts f', 'DISTINCT ON', 'SELECT 1 FROM pages', 'AS visible']);
    expect(bounded.every(b => b.opts?.signal instanceof AbortSignal && (b.opts.timeoutMs ?? 0) > 0)).toBe(true);
    expect(own.statements()).toEqual([]);
  });

  test('holdingPageFor through the view rethrows the deadline instead of refusing the entity', async () => {
    const { engine } = bench(() => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    await expect(holdingPageFor(planningView(engine, Date.now() + BUDGET), 'src', 'people/a')).rejects.toBeInstanceOf(PreparationDeadlineError);
  });

  test('readHeldPageLocation runs under the caller\'s timeout through the engine\'s own bounded executeRaw (master\'s `reads`), readHeldVersionsEdited passes none', async () => {
    const seen: Array<{ text: string; opts: unknown }> = [];
    const viaExecutor: Array<{ text: string; opts: unknown }> = [];
    const engine = new PostgresEngine();
    const executor = { executeRaw: async (text: string, _p?: unknown[], opts?: unknown) => { viaExecutor.push({ text, opts }); return []; } };
    Object.defineProperty(engine, 'engineSql', { get: () => executor });
    Object.defineProperty(engine, 'autocommitSql', { get: () => executor });
    Object.defineProperty(engine, 'executeRaw', { value: async (text: string, _p?: unknown[], opts?: unknown) => { seen.push({ text, opts }); return []; } });
    expect(await engine.readHeldPageLocation('src', 'people/a', { timeoutMs: 1234 })).toBeNull();
    expect(await engine.readHeldPageLocation('src', 'people/a')).toBeNull();
    expect(await engine.readHeldVersionsEdited('00000000-0000-0000-0000-000000000000')).toBe(0);
    expect(seen.map(s => [s.text.slice(0, 22), s.opts])).toEqual([['SELECT source_path, so', { timeoutMs: 1234 }]]);
    expect(viaExecutor.map(s => [s.text.slice(0, 22), s.opts])).toEqual([['SELECT source_path, so', undefined], ['SELECT (outcome->\'held', undefined]]);
  });
});
