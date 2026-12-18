/**
 * A remote get_ingest_log leaves out the rows its reader may not see (GBRA-431: a row that names a deleted page, or a
 * page the reader cannot read). It did so after the LIMIT, so those rows left the page short, and empty while older
 * rows the reader may see were in the log: a classic sync that deleted a note hides its own row and every earlier row
 * that named the note, and twenty of them at the top of the log made `get_ingest_log {}` answer []. The read now widens
 * its window until the page is full. PGLite, and Postgres when DATABASE_URL is set. Synthetic data only.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote get_ingest_log returns up to `limit` of the newest rows its reader may see, newest first.
 *  - Regression: the visibility filter applied to the rows a LIMIT already cut.
 *  - Why existing coverage misses it: the hiding tests (access-hidden-page-writes) read 20 rows from a log of nine.
 *  - Seam: none; rows are written with engine.logIngest as sync writes them, and the page is soft-deleted as sync does.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MCP = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
const LOCAL = { remote: false };
const refs = (out: { isError?: boolean; content: Array<{ text?: unknown }> }) => {
  expect(out.isError).toBeFalsy();
  return (JSON.parse(out.content[0]!.text as string) as Array<{ source_ref: string }>).map(r => r.source_ref);
};

for (const kind of testBackends()) describe(`remote get_ingest_log fills its page (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | null = null;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 60_000);
  afterAll(async () => { if (close) await close(); else if (engine) await engine.disconnect(); }, 60_000);

  let n = 0;
  beforeEach(async () => {
    n++;
    await engine.executeRaw('DELETE FROM ingest_log');
    for (const slug of [`notes/kept-${n}`, `notes/inbox-${n}`]) {
      const out = await dispatchToolCall(engine, 'put_page', { slug, content: `---\ntitle: ${slug}\n---\n\nBody.\n` }, MCP);
      expect(out.isError).toBeFalsy();
    }
  });
  const kept = (i: number) => engine.logIngest({ source_type: 'meeting', source_ref: `meeting-${i}`, pages_updated: [`notes/kept-${n}`], summary: `meeting ${i}` });
  const inbox = (i: number) => engine.logIngest({ source_type: 'git_sync', source_ref: `/srv/brain-example @ ${String(i).padStart(8, '0')}`, pages_updated: [`notes/inbox-${n}`], summary: `Sync: +0 ~1 -0 R0, ${i}` });
  const deleteInbox = async () => expect(await engine.softDeletePages([`notes/inbox-${n}`], { sourceId: 'default' })).toEqual([`notes/inbox-${n}`]);

  test('rows naming a deleted page at the top of the log no longer hide the older rows', async () => {
    for (let i = 0; i < 5; i++) await kept(i);
    for (let i = 0; i < 25; i++) await inbox(i);
    await deleteInbox();
    const older = ['meeting-4', 'meeting-3', 'meeting-2', 'meeting-1', 'meeting-0'];
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', {}, MCP))).toEqual(older);
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', { limit: 3 }, MCP))).toEqual(older.slice(0, 3));
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, MCP))).toEqual(older);
    // A trusted local caller still reads the newest rows whole.
    const local = refs(await dispatchToolCall(engine, 'get_ingest_log', {}, LOCAL));
    expect(local).toHaveLength(20);
    expect(local[0]).toBe('/srv/brain-example @ 00000024');
  });

  test('the page holds `limit` rows the reader may see, the newest first, when the log has them', async () => {
    for (let i = 0; i < 30; i++) { await kept(i); await inbox(i); }
    await deleteInbox();
    const want = Array.from({ length: 30 }, (_, i) => `meeting-${29 - i}`);
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', {}, MCP))).toEqual(want.slice(0, 20));
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', { limit: 7 }, MCP))).toEqual(want.slice(0, 7));
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', { limit: 50 }, MCP))).toEqual(want);
  });

  test('a log with no row the reader may see answers empty', async () => {
    for (let i = 0; i < 25; i++) await inbox(i);
    await deleteInbox();
    expect(refs(await dispatchToolCall(engine, 'get_ingest_log', {}, MCP))).toEqual([]);
  });
});
