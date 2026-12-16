/** #11926: put_pages accepts content_origin per page and as a batch default, like put_page. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';

const putPages = operations.find(op => op.name === 'put_pages')!;
let engine: PGLiteEngine;
const ctx = (): OperationContext => ({
  engine, config: { engine: 'pglite', embedding_disabled: true } as any,
  logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default',
} as OperationContext);
const page = (slug: string, extra: Record<string, unknown> = {}) => ({ slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\nBody.\n`, ...extra });
const tier = async (slug: string) => (await engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM pages WHERE slug=$1', [slug]))[0]?.trust_tier;
const run = async (params: Record<string, unknown>) => {
  try { return { result: await putPages.handler(ctx(), params) as any, error: null as any }; } catch (error) { return { result: null, error }; }
};

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
beforeEach(async () => { await disposePersistenceConsumer(engine); await resetPgliteState(engine); });

describe('put_pages content_origin', () => {
  test('per-page content_origin is accepted and tool_output is stored untrusted', async () => {
    const out = await run({ request_id: randomUUID(), pages: [page('notes/o1', { content_origin: 'tool_output' }), page('notes/o2', { content_origin: 'inferred' })] });
    expect(out.error?.message).toBeUndefined();
    expect(out.result?.state).toBe('committed');
    expect(await tier('notes/o1')).toBe('external_untrusted');
    expect(await tier('notes/o2')).toBe('agent_written');
  });

  test('batch-level content_origin defaults pages that omit it', async () => {
    const out = await run({ request_id: randomUUID(), content_origin: 'tool_output', pages: [page('notes/b1'), page('notes/b2', { content_origin: 'inferred' })] });
    expect(out.error?.message).toBeUndefined();
    expect(await tier('notes/b1')).toBe('external_untrusted');
    expect(await tier('notes/b2')).toBe('agent_written');
  });

  test('an invalid content_origin is refused', async () => {
    const out = await run({ request_id: randomUUID(), pages: [page('notes/x', { content_origin: 'bogus' })] });
    expect(out.error?.code ?? out.result?.pages?.[0]?.error?.code).toBe('invalid_params');
    expect(await tier('notes/x')).toBeUndefined();
  });
});
