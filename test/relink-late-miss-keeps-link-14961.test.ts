/**
 * #14961: a relink run that planned "unresolved" for a fact another run linked meanwhile overwrote the `linked` record,
 * so the fact kept its entity while its history said it had none.
 *
 * - `facts relink --conversation`: the late miss writes nothing, and the run reports the row as changed, not unresolved.
 * - `facts relink` with the model: the same for a late "no subject" answer.
 * - A miss nobody overtook is recorded as before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runConversationRelink } from '../src/core/facts/conversation-relink.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const MODEL = 'anthropic:claude-haiku-4-5';
const NOTES = 'notes/sketches';
const TARGET = 'people/juno-example';

for (const kind of testBackends()) {
  describe(`#14961 a late miss keeps a saved link (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => undefined;
    const config = { engine: kind, embedding_disabled: true } as never;

    beforeAll(async () => {
      if (kind === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; close = pg.close;
      }
      await engine.setConfig('decide.slots.conflict.mode', 'off');
      await engine.setConfig('facts.extraction_model', MODEL);
    }, 120_000);
    afterAll(async () => { await close(); });
    beforeEach(async () => {
      for (const table of ['fact_relink_attempts', 'facts', 'pages']) await engine.executeRaw(`DELETE FROM ${table}`);
    });
    afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

    const addTarget = () => importFromContent(engine, TARGET, '---\ntitle: Juno Example\ntype: person\n---\n\n# Juno Example\n', { noEmbed: true });
    const saved = async () => (await engine.executeRaw<Record<string, unknown>>(
      `SELECT f.entity_slug, a.outcome, a.target_slug FROM facts f LEFT JOIN fact_relink_attempts a ON a.fact_id = f.id AND a.source_id = f.source_id`))[0];

    describe('--conversation', () => {
      const relink = () => runConversationRelink(engine, config, { sourceId: 'default', slugs: [NOTES] });
      beforeEach(async () => {
        await engine.putPage(NOTES, { title: 'Recap', type: 'note', compiled_truth: 'Recap', timeline: '', frontmatter: {} });
        await engine.executeRaw(`INSERT INTO facts (source_id, fact, source, context, row_num, source_markdown_slug, attributed_to)
          VALUES ('default', 'Juno Example approved the sketches', 'cli:extract-conversation-facts', 'recap', 0, $1, 'user')`, [NOTES]);
      });

      test('the link and its record stay, and the row is reported as changed', async () => {
        const run = engine.executeRaw.bind(engine);
        let other: Awaited<ReturnType<typeof relink>> | undefined;
        const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, ...rest: [unknown[]?]) => {
          if (sql.includes('INSERT INTO fact_relink_attempts')) {
            spy.mockRestore();
            await addTarget();
            other = await relink();
          }
          return run(sql, ...rest);
        }) as never);
        const late = await relink();
        expect(other!.linked).toBe(1);
        expect(await saved()).toEqual({ entity_slug: TARGET, outcome: 'linked', target_slug: TARGET });
        expect(late).toMatchObject({ linked: 0, unresolved: 0, changed: 1, reextract_slugs: [] });
      });

      test('a miss nobody overtook is recorded', async () => {
        expect(await relink()).toMatchObject({ linked: 0, unresolved: 1, changed: 0, reextract_slugs: [NOTES] });
        expect(await saved()).toEqual({ entity_slug: null, outcome: 'conversation_unresolved', target_slug: null });
      });
    });

    describe('model answers', () => {
      const relink = (llm: boolean) => runFactsRelink(engine, { sourceId: 'default', config, llm });
      const answerNone = (before: () => Promise<unknown>) => {
        configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
        __setChatTransportForTests(async () => {
          await before();
          return { text: '{"subjects":[{"i":0,"subject":null}]}', blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
            usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } } as never;
        });
      };
      beforeEach(async () => {
        await engine.insertFact({ fact: 'Juno Example approved the sketches', kind: 'fact', entity_slug: null, visibility: 'world', source: 'chat 2026-10-01' } as never,
          { source_id: 'default' });
      });

      test('a late "no subject" keeps the link and its record', async () => {
        let linked = 0;
        answerNone(async () => { await addTarget(); linked = (await relink(false)).linked; });
        await relink(true);
        expect(linked).toBe(1);
        expect(await saved()).toEqual({ entity_slug: TARGET, outcome: 'linked', target_slug: TARGET });
      });

      test('a "no subject" nobody overtook is recorded', async () => {
        answerNone(async () => undefined);
        await relink(true);
        expect(await saved()).toEqual({ entity_slug: null, outcome: 'no_subject', target_slug: null });
      });
    });
  });
}
