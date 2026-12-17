/** #12234: log_ingest refuses a non-string pages_updated entry; a remote get_ingest_log skips a stored row that has one. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const OPTS = { remote: true, transport: 'stdio', sourceId: 'default' } as const;
let engine: PGLiteEngine;

const call = async (name: string, args: Record<string, unknown>) => {
  const r = await dispatchToolCall(engine, name, args, OPTS);
  return { isError: !!r.isError, text: r.content[0]!.text };
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('log_ingest pages_updated items (#12234)', () => {
  test('refuses page objects and stores nothing', async () => {
    const r = await call('log_ingest', { source_type: 'meeting', source_ref: 'bad-1', pages_updated: [{ slug: 'notes/a' }], summary: 'objects' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('invalid_params');
    expect((await engine.getIngestLog({ limit: 50 })).some(x => x.source_ref === 'bad-1')).toBe(false);
  });

  test('remote get_ingest_log still answers when a stored row names a non-string', async () => {
    await call('put_page', { slug: 'notes/a', content: '---\ntitle: A\n---\nbody\n' });
    const ok = await call('log_ingest', { source_type: 'meeting', source_ref: 'ok-1', pages_updated: ['notes/a'], summary: 'one page' });
    expect(ok.isError).toBe(false);
    // A row written before the check existed.
    await engine.logIngest({ source_type: 'meeting', source_ref: 'old-2', pages_updated: [{ slug: 'notes/a' }] as unknown as string[], summary: 'objects' });
    const r = await call('get_ingest_log', {});
    expect(r.isError).toBe(false);
    const refs = (JSON.parse(r.text) as Array<{ source_ref: string }>).map(x => x.source_ref);
    expect(refs).toContain('ok-1');
    expect(refs).not.toContain('old-2');
  });
});
