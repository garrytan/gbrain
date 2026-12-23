/**
 * Automatic extraction does not save a fact about the page it reads: the fact would only repeat that page. The facts
 * about anybody else, and the ones with no proven subject, are saved as before; so is what a person or an agent states
 * (`remember`, `extract_facts` on a turn that names the page, a Facts table on the page).
 *
 * Page writes on a managed brain and a plain one, with and without files, with a stubbed model. Made-up names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const OWN = 'companies/acme-example', OTHER = 'people/alice-example';
const BODY = 'Acme Example makes garden tools. It was founded in a small town. Alice Example runs its workshop. The lease ends in the autumn.\n\nMore about the week, written down in full sentences.';
const FACTS = {
  named: { fact: 'Acme Example makes garden tools.', entity: OWN },
  byName: { fact: 'Acme Example was founded in a small town.', entity: 'Acme Example' },
  unnamed: { fact: 'The company was founded in a small town.', entity: null },
  other: { fact: 'Alice Example runs the workshop.', entity: OTHER },
  unproven: { fact: 'Bob Unknown signed the lease that ends in the autumn.', entity: null },
};
afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

function model(facts: Array<{ fact: string; entity: string | null }>) {
  configureGateway({ chat_model: 'openai:gpt-test', env: { OPENAI_API_KEY: 'test' } });
  __setChatTransportForTests(async () => ({ text: JSON.stringify({ facts: facts.map(f => ({ ...f, kind: 'fact', confidence: 0.9, notability: 'high' })) }),
    blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'openai:gpt-test', providerId: 'openai' }));
}
async function readPage(engine: BrainEngine, slug: string) {
  const p = (await engine.getPage(slug, { sourceId: 'default' }))!;
  const result = await runFactsBackstop({ slug: p.slug, type: p.type, compiled_truth: p.compiled_truth, frontmatter: p.frontmatter },
    { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'inline', visibility: 'world', remote: false });
  if (result.mode !== 'inline') throw new Error('expected inline');
  return result;
}
const active = async (engine: BrainEngine) => (await engine.executeRaw<{ fact: string; entity_slug: string | null }>(
  'SELECT fact, entity_slug FROM facts WHERE expired_at IS NULL ORDER BY fact')).map(f => [f.fact, f.entity_slug]);
const context = (engine: BrainEngine): OperationContext => ({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
  logger: { info() {}, warn() {}, error() {} } });

const EXPECTED = [[FACTS.other.fact, OTHER], [FACTS.unproven.fact, null]];

async function seed(engine: BrainEngine) {
  await engine.putPage(OWN, { type: 'note', title: 'Acme Example', compiled_truth: BODY }, { sourceId: 'default' });
  await engine.putPage(OTHER, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example lives in a made-up town.' }, { sourceId: 'default' });
}

for (const backend of testBackends()) describe(`facts about the page they are read from (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let pglite: PGLiteEngine;
  beforeAll(async () => {
    if (databaseUrl) return;
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
  }, 120_000);
  afterAll(async () => { await pglite?.disconnect(); });

  async function plainBrain(files: boolean, run: (engine: BrainEngine) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-own-page-'));
    if (!databaseUrl) await resetPgliteState(pglite);
    const { engine, close } = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : { engine: pglite as BrainEngine, close: async () => {} };
    try {
      await withEnv({ GBRAIN_HOME: emptyHome(), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await seed(engine);
        if (files) {
          for (const slug of [OWN, OTHER]) {
            const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
            mkdirSync(dirname(join(dir, slug)), { recursive: true });
            writeFileSync(join(dir, `${slug}.md`), serializePageToMarkdown(snapshot.page, snapshot.tags));
          }
          await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [dir]);
        }
        _resetWriteThroughCacheForTest();
        await run(engine);
      });
    } finally { await close(); _resetWriteThroughCacheForTest(); rmSync(dir, { recursive: true, force: true }); }
  }

  for (const files of [true, false]) {
    test(`a plain brain ${files ? 'with files' : 'without files'} saves only the facts about others`, () => plainBrain(files, async engine => {
      model(Object.values(FACTS));
      expect(await readPage(engine, OWN)).toMatchObject({ inserted: 2, own_page_skipped: 3 });
      expect(await active(engine)).toEqual(EXPECTED);
      expect((await engine.getPage(OWN, { sourceId: 'default' }))!.compiled_truth).toBe(BODY);
    }), 120_000);
  }

  test('a managed brain saves only the facts about others, and nothing when every fact is about the page', () => managedBrain(async ({ engine, ctx }) => {
    for (const [slug, title, type, body] of [[OWN, 'Acme Example', 'note', BODY], [OTHER, 'Alice Example', 'person', 'Alice Example lives in a made-up town.']] as const) {
      await operationsByName.put_page!.handler(ctx, { slug, content: `---\ntype: ${type}\ntitle: ${title}\n---\n\n${body}` });
    }
    model([FACTS.named, FACTS.unnamed]);
    expect(await readPage(engine, OWN)).toMatchObject({ inserted: 0, own_page_skipped: 2 });
    expect(await active(engine)).toEqual([]);
    const { revision } = (await engine.readPageSnapshot(OWN, { sourceId: 'default' }))!;
    await operationsByName.put_page!.handler(ctx, { slug: OWN, expected_revision: revision, content: `---\ntype: note\ntitle: Acme Example\n---\n\n${BODY}\n\nOne more line.` });
    model(Object.values(FACTS));
    expect(await readPage(engine, OWN)).toMatchObject({ inserted: 2, own_page_skipped: 3 });
    expect(await active(engine)).toEqual(EXPECTED);
  }, { databaseUrl }), 120_000);

  test('a page only some people may read: its facts about others stay on it, its facts about itself are left out', () => plainBrain(false, async engine => {
    await engine.putPage(OWN, { type: 'note', title: 'Acme Example', compiled_truth: BODY, frontmatter: { readable_by: ['alice-example'] } }, { sourceId: 'default' });
    model(Object.values(FACTS));
    expect(await readPage(engine, OWN)).toMatchObject({ inserted: 2, own_page_skipped: 3 });
    expect((await active(engine)).map(([fact]) => fact)).toEqual([FACTS.other.fact, FACTS.unproven.fact]);
  }), 120_000);

  test('what a person or an agent states about a page is kept', () => plainBrain(false, async engine => {
    const ctx = context(engine);
    await operationsByName.remember!.handler(ctx, { fact: 'Acme Example opens a second shop.', entity: OWN, provenance: 'chat' });
    model([{ fact: 'Acme Example has nine employees.', entity: OWN }]);
    await operationsByName.extract_facts!.handler(ctx, { turn_text: 'By the way, Acme Example has nine employees.', source_slug: OWN, visibility: 'world' });
    const table = '## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Written into the table by hand | fact | 1.0 | world | high | 2026-01-01 |  | me |  |\n<!--- gbrain:facts:end -->';
    await engine.putPage('companies/table-example', { type: 'company', title: 'Table Example', compiled_truth: `A page with a table.\n\n${table}` }, { sourceId: 'default' });
    await runExtractFacts(engine, { sourceId: 'default', slugs: ['companies/table-example'] });
    expect(await active(engine)).toEqual([
      ['Acme Example has nine employees.', OWN],
      ['Acme Example opens a second shop.', OWN],
      ['Written into the table by hand', 'companies/table-example'],
    ]);
  }), 120_000);
});
