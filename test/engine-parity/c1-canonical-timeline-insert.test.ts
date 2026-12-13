/**
 * C1 TIMELINE-1: the canonical timeline insert a page publication makes (persistence/canonical-projections.ts) runs
 * through the typed `insertCanonicalTimelineRows` member on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `insertCanonicalTimelineRows(pageId, rows)` inserts the rows in body order inside the caller's write
 *    transaction, skips a row whose (page, date, md5(summary), source) is already stored (ON CONFLICT DO NOTHING),
 *    and leaves nothing behind when that transaction rolls back. On the SQL engines it sends the exact statement the
 *    publication sent before (frozen in test/helpers/c1-legacy-canonical-timeline.ts) with the same parameters
 *    (JSON key order ord, date, source, summary, detail). An MCP `put_page` of a page with dated bullets commits on
 *    every arm, including a page whose timeline needs more than one insert chunk (500 rows per statement), and the
 *    stored rows match PGLite's. The held-removal re-projection (`reprojectTimelineRow`) inserts the body's row the same way.
 *  - Regression: on a Rust brain the publication sent the insert as raw SQL through `executeRaw`, which the Rust engine
 *    never serves, so MCP import stopped at a page with a timeline (engine_capability_missing, raw_sql).
 *  - Why existing coverage misses it: the timeline-bytes parity case imports through `runImport`, which writes the
 *    timeline through the import members, not the publication; c1-canonical-timeline.test.ts covers the delete only.
 *  - Seam: the SQL capture wraps the SQL engine's own executor slot and is restored after the case; everything else is
 *    real engines. Serial ids and wall-clock stamps are left out of the row comparison.
 *
 * Strict: a typed `engine_capability_missing` from any call fails the case.
 */
import { afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { INSERT_SQL, legacyCanonicalInsert } from '../helpers/c1-legacy-canonical-timeline.ts';
import { reprojectTimelineRow } from '../../src/core/persistence/canonical-projections.ts';
import type { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { resetGateway } from '../../src/core/ai/gateway.ts';

// The MCP case configures the process-global gateway; put back the preload's baseline for the next file.
afterAll(() => resetGateway());

const { arms, resetArm } = parityArms(testBackends());
const SLUG = 'notes/timeline-insert';
type Row = { date: string; source: string; summary: string; detail: string };
type Insert = BrainEngine & { insertCanonicalTimelineRows(pageId: number, rows: readonly Row[]): Promise<void> };

const shape = (rows: Array<Record<string, unknown>>) => rows.map(r => ({ date: String(r.date).slice(0, 10), source: r.source, summary: r.summary, detail: r.detail }));

async function seedPage(tx: BrainEngine) {
  await tx.putPage(SLUG, { type: 'note', title: 'Timeline insert', compiled_truth: 'Timeline fixture.', timeline: '' });
  await tx.addTimelineEntry(SLUG, { date: '2025-01-02', source: 'fixture', summary: 'already stored', detail: 'old' });
  return (await tx.readPageSnapshot(SLUG, { sourceId: 'default' }))!.page.id;
}

const ROWS: Row[] = [
  { date: '2025-01-03', source: 'fixture', summary: 'third', detail: 'c' },
  { date: '2025-01-01', source: 'fixture', summary: 'first', detail: 'a' },
  { date: '2025-01-02', source: 'fixture', summary: 'already stored', detail: 'new detail is not written' },
  { date: '2025-01-01', source: 'fixture', summary: 'first', detail: 'duplicate in one statement' },
  { date: '2025-01-01', source: 'other', summary: 'first', detail: 'other source is its own row' },
  { date: '2025-01-04', source: '', summary: 'empty source', detail: '' },
];

test('typed canonical timeline insert: body order, ON CONFLICT DO NOTHING, rollback and arm parity', async () => {
  const results: Array<{ backend: string; rows: unknown; again: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    const stored = await engine.transaction(async tx => {
      const pageId = await seedPage(tx);
      await (tx as Insert).insertCanonicalTimelineRows(pageId, ROWS);
      return { pageId, rows: shape(await tx.listStoredTimelineRowsOrdered(pageId) as never) };
    });
    // A repeated insert of the same rows adds nothing.
    const again = await engine.transaction(async tx => {
      await (tx as Insert).insertCanonicalTimelineRows(stored.pageId, ROWS);
      return shape(await tx.listStoredTimelineRowsOrdered(stored.pageId) as never);
    });
    expect(again).toEqual(stored.rows);
    // A rolled-back transaction leaves no inserted row.
    await expect(engine.transaction(async tx => {
      await (tx as Insert).insertCanonicalTimelineRows(stored.pageId, [{ date: '2026-01-01', source: 'fixture', summary: 'rolled back', detail: '' }]);
      expect(shape(await tx.listStoredTimelineRowsOrdered(stored.pageId) as never).some(r => r.summary === 'rolled back')).toBe(true);
      throw new Error('roll back');
    })).rejects.toThrow('roll back');
    const after = await engine.transaction(async tx => shape(await tx.listStoredTimelineRowsOrdered(stored.pageId) as never));
    expect(after).toEqual(stored.rows);
    results.push({ backend: arm.backend, rows: stored.rows, again });
  }
  expect((results[0]!.rows as Row[]).map(r => `${r.date}|${r.source}|${r.summary}|${r.detail}`)).toEqual([
    '2025-01-01|fixture|first|a', '2025-01-01|other|first|other source is its own row', '2025-01-02|fixture|already stored|old',
    '2025-01-03|fixture|third|c', '2025-01-04||empty source|',
  ]);
  for (const r of results) expect(JSON.stringify(r)).toBe(JSON.stringify({ ...results[0], backend: r.backend }));
}, 120_000);

for (const backend of testBackends()) {
  test(`canonical timeline insert SQL ${backend}: typed member sends the frozen statement and parameters, and its rows match the raw statement`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
    const json = JSON.stringify(ROWS.map((row, ord) => ({ ord, date: row.date, source: row.source, summary: row.summary, detail: row.detail })));
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const typed = await engine.transaction(async tx => {
      const pageId = await seedPage(tx);
      const own = Object.getOwnPropertyDescriptor(tx, slot);
      const base = (tx as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
      const wrapped = new Proxy(base, { get(target, key) {
        if (key === 'executeRaw') return (sql: string, params: unknown[], ...rest: never[]) => { seen.push({ sql, params }); return target.executeRaw(sql as never, params as never, ...rest); };
        const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v;
      } });
      Object.defineProperty(tx, slot, { configurable: true, get: () => wrapped });
      try { await (tx as Insert).insertCanonicalTimelineRows(pageId, ROWS); }
      finally { if (own) Object.defineProperty(tx, slot, own); else delete (tx as unknown as Record<string, unknown>)[slot]; }
      expect(seen).toEqual([{ sql: INSERT_SQL, params: [pageId, json] }]);
      return shape(await tx.listStoredTimelineRowsOrdered(pageId) as never);
    });
    await resetArm(arm);
    const raw = await engine.transaction(async tx => {
      const pageId = await seedPage(tx);
      await legacyCanonicalInsert(tx, pageId, ROWS);
      return shape(await tx.listStoredTimelineRowsOrdered(pageId) as never);
    });
    expect(typed).toEqual(raw);
  }, 60_000);
}

test('held-removal re-projection inserts the body row through the typed member on every arm', async () => {
  const results: unknown[] = [];
  const body = { compiled_truth: 'Body.', timeline: '- **2025-02-01** | Re-projected row\n- **2025-02-02** | Other row\n' };
  for (const arm of arms()) {
    await resetArm(arm);
    const rows = await arm.engine.transaction(async tx => {
      const pageId = await seedPage(tx);
      const hit = await reprojectTimelineRow(tx, pageId, body as never, SLUG, { date: '2025-02-01', source: 'markdown', summary: 'Re-projected row' });
      const miss = await reprojectTimelineRow(tx, pageId, body as never, SLUG, { date: '2025-02-03', source: 'markdown', summary: 'Not in body' });
      expect([hit, miss]).toEqual([true, false]);
      return shape(await tx.listStoredTimelineRowsOrdered(pageId) as never);
    });
    expect(rows.map(r => r.summary)).toEqual(['already stored', 'Re-projected row']);
    results.push(rows);
  }
  for (const r of results) expect(JSON.stringify(r)).toBe(JSON.stringify(results[0]));
}, 120_000);

const bullets = (n: number) => Array.from({ length: n }, (_, i) => {
  const day = new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
  return `- **${day}** | Event ${String(i).padStart(4, '0')}`;
}).join('\n');
const PAGES: Array<[string, string]> = [
  ['notes/timeline-small', `---\ntype: note\ntitle: Small timeline\n---\nA page with dated bullets.\n\n<!-- timeline -->\n\n## Timeline\n\n- **2024-01-05** | Founded\n- **2024-03-01** | Raised a seed round\n- **2024-03-01** | Raised a seed round\n`],
  ['notes/timeline-chunked', `---\ntype: note\ntitle: Chunked timeline\n---\nA page whose timeline needs two insert statements.\n\n<!-- timeline -->\n\n## Timeline\n\n${bullets(503)}\n`],
];

test('MCP put_page of pages with dated bullets commits and stores the same timeline rows on every arm', async () => {
  const { configureGateway } = await import('../../src/core/ai/gateway.ts');
  const { LEGACY_EMBEDDING_CONFIG } = await import('../helpers/legacy-embedding-config.ts');
  const { dispatchToolCall } = await import('../../src/mcp/dispatch.ts');
  const { registerLocalWriter } = await import('../../src/core/persistence/identity.ts');
  const { disposePersistenceConsumer, startPersistenceConsumer } = await import('../../src/core/persistence/service.ts');
  const results: Array<{ backend: string; pages: unknown }> = [];
  for (const arm of arms()) {
    await resetArm(arm);
    const engine = arm.engine;
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    await registerLocalWriter(engine, 'stdio');
    const opts = { remote: true, transport: 'stdio' as const, sourceId: 'default', config: { engine: arm.backend, embedding_disabled: true }, writeWaitMs: 10_000 };
    const consumer = startPersistenceConsumer(engine, opts.config as never) as unknown as PersistenceConsumer;
    const pages: Record<string, unknown> = {};
    // The publication's timeline insert never goes through executeRaw (the Rust engine refuses raw SQL).
    const raw = engine.executeRaw; const sites: string[] = [];
    engine.executeRaw = (async function (this: BrainEngine, ...args: unknown[]) { sites.push(String(args[0])); return raw.apply(this, args as never); }) as typeof raw;
    try {
      await consumer.withBackgroundEffectsPaused(async () => {
        for (const [i, [slug, content]] of PAGES.entries()) {
          const request_id = `c0480000-0000-4000-8000-0000000003${String(i).padStart(2, '0')}`;
          const write = await dispatchToolCall(engine, 'put_page', { request_id, slug, content }, opts);
          const text = (write.content[0] as { text: string }).text;
          expect(sites.filter(sql => sql.startsWith('INSERT INTO timeline_entries'))).toEqual([]);
          expect({ slug, isError: write.isError, text: write.isError ? text : undefined }).toEqual({ slug, isError: undefined, text: undefined });
          expect(JSON.parse(text).state).toBe('committed');
          const page = await engine.readPageSnapshot(slug, { sourceId: 'default' });
          pages[slug] = shape(await engine.listStoredTimelineRowsOrdered(page!.page.id) as never);
        }
      });
    } finally { engine.executeRaw = raw; await disposePersistenceConsumer(engine); }
    expect((pages['notes/timeline-small'] as Row[]).map(r => `${r.date}|${r.summary}`)).toEqual(['2024-01-05|Founded', '2024-03-01|Raised a seed round']);
    expect((pages['notes/timeline-chunked'] as Row[]).length).toBe(503);
    results.push({ backend: arm.backend, pages });
  }
  for (const r of results) expect(JSON.stringify(r.pages)).toBe(JSON.stringify(results[0]!.pages));
}, 240_000);
