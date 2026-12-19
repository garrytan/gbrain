/**
 * context_pack's pull brief (`counterparty`, wave 5 D5) resolves the person or company it is about, then reads dated
 * items about them in the source it resolved in. The pack's `entities` resolve across the caller's readable sources,
 * home first (#6723).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: the counterparty resolves the way the pack's entities do: the home source first, then every other
 *     source the caller reads; a name only a source outside the caller's reach holds stays unresolved.
 *  2. Regression: the counterparty resolved in the home source only. With a federated second source, a context_pack
 *     whose `entities` found Zoe Example's card in `wiki` answered the same name as `counterparty` with
 *     `counterparty_unresolved` and no items. Fails on master.
 *  3. Existing coverage: proactive-brief and context-pack tests use one source.
 *  4. Seam: the `context_pack` operation handler on a PGLite brain with two sources and a local federated scope.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';

let engine: PGLiteEngine;
const noop = { info() {}, warn() {}, error() {} };
const ctx = (federated: string[]) => ({ engine, config: { engine: 'pglite' }, logger: noop, dryRun: false, remote: false, sourceId: 'default',
  localFederatedSourceIds: federated, takesHoldersAllowList: ['world'] }) as unknown as OperationContext;
const pack = async (c: OperationContext, p: Record<string, unknown>) => { __resetHotMemoryCacheForTests(); return await operationsByName.context_pack!.handler(c, p) as any; };

async function person(sourceId: string, slug: string, title: string, body: string): Promise<void> {
  const imported = await importFromContent(engine, slug, `---\ntitle: ${title}\ntype: person\n---\n\n${body}\n`, { noEmbed: true, sourceId });
  expect(imported.status).toBe('imported');
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('wiki', 'wiki', '{"federated": true}') ON CONFLICT (id) DO NOTHING`);
  await person('wiki', 'people/zoe-example', 'Zoe Example', 'Zoe Example runs procurement.');
  await person('default', 'people/dan-example', 'Dan Example', 'Dan Example runs sales.');
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('context_pack counterparty resolves across the readable sources', () => {
  test('a counterparty that lives in a federated source resolves there, like the entity card', async () => {
    const res = await pack(ctx(['default', 'wiki']), { entities: 'Zoe Example', counterparty: 'Zoe Example' });
    expect(res.cards.map((c: any) => `${c.source_id}:${c.slug}`)).toEqual(['wiki:people/zoe-example']);
    expect(res.brief.reason).not.toBe('counterparty_unresolved');
    expect(res.brief.counterparty).toMatchObject({ slug: 'people/zoe-example', display: 'Zoe Example' });
  });

  test('a counterparty of the home source resolves as before', async () => {
    const res = await pack(ctx(['default', 'wiki']), { counterparty: 'Dan Example' });
    expect(res.brief.counterparty).toMatchObject({ slug: 'people/dan-example' });
  });

  test('a source the caller does not read is not searched', async () => {
    const res = await pack(ctx(['default']), { counterparty: 'Zoe Example' });
    expect(res.brief.reason).toBe('counterparty_unresolved');
  });
});
