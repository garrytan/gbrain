/**
 * #13216: near duplicates now stay as separate facts, so a changed fact has to be ended by what the user does, not by
 * how close the two wordings are. Each way a user states a change still ends the old fact, and a later nightly
 * consolidate leaves the new one alone. The claims differ by one word and their embeddings are at cosine 0.99.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import { runPhaseConsolidate } from '../../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { CONFIRM_CODE_LENGTH, type TerminalProbe } from '../../src/core/policy/authority.ts';
import { localRulesCtx, runCorrect } from '../../src/core/rules/correct.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const DIMS = 1536, MODEL = 'openai:text-embedding-3-large', ENTITY = 'people/alice-example';
const OLD = 'Alice Example prefers remote work.', NEW = 'Alice Example prefers office work.';
/** Consolidate leaves an entity with fewer than three facts alone. */
const OTHERS = ['Harbor tea is green.', 'The harbor bus is blue.'];
const ownerTerminal: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true,
  readAnswer: async prompt => /Type ([0-9a-f]+) /.exec(prompt)![1]!.slice(0, CONFIRM_CODE_LENGTH) };

for (const backend of testBackends()) describe(`#13216 a change the user makes still ends the old fact (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;

  function vectorOf(claim: string): number[] {
    const vector = new Array<number>(DIMS).fill(0);
    const own = [OLD, NEW, ...OTHERS].indexOf(claim) + 2;
    if (claim !== OLD && claim !== NEW) vector[own] = 1;
    else { vector[0] = Math.sqrt(0.99); vector[own] = 0.1; }
    return vector;
  }

  beforeAll(async () => {
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorOf) })) as never);
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 }));
  }, 180_000);
  beforeEach(async () => {
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorOf) })) as never);
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM takes');
    await savePage([]);
  });
  afterEach(() => { __setEmbedTransportForTests(null); });
  afterAll(async () => { resetGateway(); await close?.(); }, 60_000);

  async function savePage(claims: readonly string[]) {
    const rows = claims.map((claim, i) => `| ${i + 1} | ${claim} | preference | 1.0 | world | high | 2026-0${i + 1}-01 |  | s |  |`);
    const table = ['| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
      '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', ...rows];
    await engine.putPage(ENTITY, { type: 'person', title: 'Alice Example', timeline: '', frontmatter: {},
      compiled_truth: claims.length ? ['A synthetic person.', '', '## Facts', '', '<!--- gbrain:facts:begin -->', ...table, '<!--- gbrain:facts:end -->', ''].join('\n') : 'A synthetic person.' });
  }
  async function seed(): Promise<string> {
    let id = 0;
    for (const [i, fact] of [...OTHERS, OLD].entries()) ({ id } = await engine.insertFact({ fact, kind: 'preference', entity_slug: ENTITY, visibility: 'world', source: 'test', confidence: 1,
      valid_from: new Date(Date.now() - (96 - i) * 3_600_000), embedding: Float32Array.from(vectorOf(fact)), embedding_model: MODEL }, { source_id: 'default' }));
    return String(id);
  }
  const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL AND valid_until IS NULL ORDER BY fact')).map(row => row.fact);
  const changed = [NEW, ...OTHERS].sort();

  async function expectOldEnded() {
    expect(await active()).toEqual(changed);
    await runPhaseConsolidate(engine, {});
    expect(await active()).toEqual(changed);
    expect((await engine.executeRaw('SELECT 1 FROM facts WHERE fact = $1', [OLD])).length).toBe(1);
  }

  test('correct', async () => {
    const wrong = await seed();
    const out = await runCorrect(localRulesCtx(engine), { rule: 'Alice Example prefers office work; never plan remote days for her.', fact_id: wrong, corrected_fact: NEW, entity: ENTITY }, { probe: ownerTerminal });
    expect(out.effect).toMatchObject({ rule: 'active', fact: 'replaced' });
    await expectOldEnded();
  }, 60_000);

  test('remember with replaces', async () => {
    const wrong = await seed();
    await handleToolCall(engine, 'remember', { fact: NEW, replaces: wrong, entity: ENTITY, provenance: 'the user said so' });
    await expectOldEnded();
  }, 60_000);

  test("editing the row in the page's Facts table", async () => {
    await savePage([...OTHERS, OLD]);
    await runExtractFacts(engine, { slugs: [ENTITY] });
    expect(await active()).toEqual([OLD, ...OTHERS].sort());
    await savePage([...OTHERS, NEW]);
    await runExtractFacts(engine, { slugs: [ENTITY] });
    await expectOldEnded();
  }, 60_000);

  test("striking the old row in the page's Facts table and adding the new one", async () => {
    await savePage([...OTHERS, OLD]);
    await runExtractFacts(engine, { slugs: [ENTITY] });
    await savePage([...OTHERS, `~~${OLD}~~`, NEW]);
    await runExtractFacts(engine, { slugs: [ENTITY] });
    await expectOldEnded();
  }, 60_000);
});
