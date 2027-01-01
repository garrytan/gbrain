/**
 * A forgotten fact keeps its tier and its reason when the page around it is read or written again (the forgotten half of #10055).
 *
 * 1. Protects: `forget` writes the fixed note `forgotten: memory withdrawn` to the page's fence, and its `reason`, if any, to the
 *    fact row. The fence note is a rendering: the extract_facts reconcile (the sweep runs it after every start of `serve`) and a
 *    later save of the page leave the row as `forget` wrote it.
 * 2. Fails when: the reconcile copies the note over the row. That drops the reason, and on an owner's page it stamps an agent's
 *    fact `operator_curated`, so the same `forget`, an idempotent call, is refused and asks the owner about a fact that is gone.
 * 3. No new seam: the real tools and the real reconcile.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { withWriteTrust } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const SLUG = 'companies/acme-example';

for (const backend of testBackends()) describe(`a forgotten fact keeps its tier and reason (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    await engine.transaction(tx => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'managed_file_import' } },
      () => tx.putPage(SLUG, { type: 'company', title: 'Acme Example', compiled_truth: '# Acme Example\n\nBuilds warehouse robots.\n', timeline: '', frontmatter: {} })));
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); }, 180_000);

  async function call(tool: string, params: Record<string, unknown>, remote = true) {
    const res = await dispatchToolCall(engine, tool, params, { remote, sourceId: 'default' });
    const body = JSON.parse(res.content[0]!.text!) as Record<string, unknown>;
    expect(res.isError === true, JSON.stringify(body)).toBe(false);
    return body;
  }
  const row = async (id: string) => (await engine.executeRaw<Record<string, unknown>>(
    'SELECT context, trust_tier, write_origin, expired_at::text AS expired_at, valid_until::text AS valid_until FROM facts WHERE id=$1', [id]))[0]!;

  for (const reason of [undefined, 'user asked']) test(`forgotten ${reason ? 'with' : 'without'} a reason`, async () => {
    const id = String((await call('remember', { fact: `Acme Example pays by invoice (${reason})`, provenance: 'user said in chat', entity: SLUG })).id);
    expect((await call('forget', { fact_id: id, ...(reason ? { reason } : {}) })).expired).toBe(true);
    const forgotten = await row(id);
    expect(forgotten).toMatchObject({ trust_tier: 'agent_written', context: reason ? `forgotten: ${reason}` : null });
    expect((await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!.page.compiled_truth).toContain('forgotten: memory withdrawn');

    await runExtractFacts(engine, { slugs: [SLUG] });
    expect(await row(id)).toEqual(forgotten);
    expect((await call('forget', { fact_id: id })).expired).toBe(false);
    expect(await engine.executeRaw('SELECT 1 FROM trust_proposals')).toEqual([]);
  }, 60_000);

  test('a later save of the page leaves them as they are, an explicit note still updates one', async () => {
    const all = () => engine.executeRaw<Record<string, unknown>>('SELECT id, context, trust_tier, write_origin FROM facts ORDER BY id');
    const save = async (edit: (text: string) => string) => {
      const { page, revision } = (await engine.readPageSnapshot(SLUG, { sourceId: 'default' }))!;
      const text = edit(page.compiled_truth);
      expect(text).not.toBe(page.compiled_truth);
      await call('put_page', { slug: SLUG, content: `---\ntype: company\ntitle: Acme Example\n---\n\n${text}`, expected_revision: revision }, false);
    };
    const before = await all();
    await save(text => text.replace('warehouse robots', 'harbour robots'));
    expect(await all()).toEqual(before);
    await save(text => text.replace('forgotten: memory withdrawn', 'forgotten: the contract ended'));
    expect((await all()).map(fact => fact.context)).toEqual(['forgotten: the contract ended', 'forgotten: user asked']);
  }, 60_000);
});
