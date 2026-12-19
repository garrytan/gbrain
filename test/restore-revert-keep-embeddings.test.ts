/**
 * restore_page and revert_version republish a page through put_page's import, forced to re-chunk so a restored or
 * reverted page is written even when its text is unchanged.
 *
 * 1. Protects: the import still keeps the stored vector of every chunk whose text it writes again, as put_page does,
 *    so restoring a soft-deleted page sends nothing to the embedding provider and reverting to a version sends only
 *    the chunks that differ from the page's stored ones.
 * 2. Fails when: the forced re-chunk (or the tombstone) also turns off the vector reuse, so every chunk of the page is
 *    embedded again: a restore of an unchanged page pays for all of it.
 * 3. PGLite, in process; the embedding provider is the gateway's transport seam (no network, no spend).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';

const DIMS = 1536;
const SLUG = 'notes/plan-example';
const embeddedInputs: string[] = [];
let engine: PGLiteEngine;
let ctx: OperationContext;

const PARAS = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} about the acme-example widget plan, with enough words to fill a chunk of text.`);
const page = (paras: string[]) => `---\ntitle: Plan\ntype: note\n---\n\n${paras.join('\n\n')}\n`;
const EDITED = [...PARAS, 'One more paragraph about the plan, added by an edit.'];

const op = (name: string, params: Record<string, unknown>) =>
  operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await runPersistenceEffects(engine, ctx.config as never, { hostId: localHostId(), limit: 50 });
}
async function revision(): Promise<string> {
  return (await engine.executeRaw<{ r: string }>('SELECT knowledge_revision::text AS r FROM pages WHERE slug=$1', [SLUG]))[0]!.r;
}
async function chunks(): Promise<{ n: number; embedded: number }> {
  const [row] = await engine.executeRaw<{ n: number; e: number }>(
    'SELECT count(*)::int AS n, count(c.embedding)::int AS e FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug=$1', [SLUG]);
  return { n: row!.n, embedded: row!.e };
}
async function embeddedBy(write: () => Promise<unknown>): Promise<number> {
  const before = embeddedInputs.length;
  await write();
  await settle();
  return embeddedInputs.length - before;
}

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embeddedInputs.push(...values);
    return { embeddings: values.map(() => Array.from({ length: DIMS }, (_, i) => (i === 0 ? 1 : 0))) };
  }) as never);
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  ctx = { engine, config: { engine: 'pglite', embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS } as never,
    sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
});

afterAll(async () => {
  __setEmbedTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

test('restore_page of an unchanged page sends no chunk to the provider again, and every chunk keeps a vector', async () => {
  expect(await embeddedBy(() => op('put_page', { slug: SLUG, content: page(PARAS) }))).toBeGreaterThan(1);
  const stored = await chunks();
  expect(stored.embedded).toBe(stored.n);
  expect(await embeddedBy(async () => op('delete_page', { slug: SLUG, expected_revision: await revision() }))).toBe(0);
  const sent = await embeddedBy(async () => op('restore_page', { slug: SLUG, expected_revision: await revision() }));
  expect(await chunks()).toEqual(stored);
  expect(sent).toBe(0);
}, 120_000);

test('revert_version sends only the chunks that differ from the stored ones, as put_page of the same text does', async () => {
  expect(await embeddedBy(async () => op('put_page', { slug: SLUG, content: page(EDITED), expected_revision: await revision() }))).toBe(1);
  const versions = await op('get_versions', { slug: SLUG }) as unknown as Array<{ id: number }> | { versions: Array<{ id: number }> };
  const newest = Math.max(...(Array.isArray(versions) ? versions : versions.versions).map(v => Number(v.id)));
  const reverted = await embeddedBy(async () => op('revert_version', { slug: SLUG, version_id: newest, expected_revision: await revision() }));
  expect((await chunks()).embedded).toBe((await chunks()).n);
  expect(await embeddedBy(async () => op('put_page', { slug: SLUG, content: page(EDITED), expected_revision: await revision() }))).toBe(1);
  const put = await embeddedBy(async () => op('put_page', { slug: SLUG, content: page(PARAS), expected_revision: await revision() }));
  expect(put).toBe(1);
  expect(reverted).toBe(put);
}, 120_000);
