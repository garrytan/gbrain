/**
 * The session-start learned count line counts only what `gbrain learned` would show: a fact withdrawn,
 * a promise whose loop was closed and a filled page later deleted leave the count, an unseen item
 * keeps its run, and the line says nothing at zero and names the period it covers.
 *
 * 1. Protects: the line's count matches the learned view's live list across withdrawn facts, closed
 *    promises and deleted pages; a shown item clears the line; at zero there is no line; the wording
 *    never claims a single night for the seven-day window.
 * 2. Fails when: the count includes a hidden target, repeats after learned showed the live items, or
 *    says "last night".
 * 3. Real seams: PGLite (and Postgres when DATABASE_URL is set) with no git repository, runCycle, the
 *    serve's context pack handler and MCP dispatch while the surface is local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runCycle } from '../src/core/cycle.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { LEARNING_PUSH_KEY, learnedPushLine } from '../src/core/learning/push.ts';
import { LEARNING_WATERMARK_KEY } from '../src/core/learning/derive.ts';
import type { LearnedView } from '../src/core/learning/read.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const SRC = 'source-a';
const ENTITY = 'people/bob-example';
const page = (type: string, title: string, body: string, fm: string[] = []) => ['---', `type: ${type}`, `title: ${title}`, ...fm, '---', `# ${title}`, '', body].join('\n');

for (const backend of testBackends()) {
  describe(`learned push line (${backend}, repo-less)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const parse = (out: { isError?: boolean; content: Array<{ text: string }> }) => JSON.parse(out.content[0]!.text);
    const local = async (op: string, params: Record<string, unknown> = {}) => parse(await dispatchToolCall(engine, op, params, { remote: false, sourceId: SRC }));
    const derive = async () => (await runCycle(engine, { brainDir: null, phases: ['learning_derive'] })).phases.find(p => p.phase === 'learning_derive')!;
    const insertFact = async (fact: string) => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, created_at, valid_from)
         VALUES ($1, $2, $3, 'fact', 'private', 'mcp:extract_facts', now(), now()) RETURNING id`, [SRC, ENTITY, fact]);
      return Number(row!.id);
    };
    let session = 0;
    const startLine = async () => (await makeContextPackIpcHandler(engine, SRC)({ trigger: 'session-start:startup', sessionId: `session-${++session}` } as never))!.text;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      await importFromContent(engine, ENTITY, page('person', 'Bob Example', 'Bob is a founder.'), { sourceId: SRC });
    }, 240_000);

    afterAll(async () => { await close?.(); }, 60_000);

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM learning_items');
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SRC]);
      await engine.executeRaw('DELETE FROM open_loops WHERE source_id = $1', [SRC]);
      await engine.executeRaw('DELETE FROM config WHERE key = ANY($1::text[])', [[LEARNING_WATERMARK_KEY, LEARNING_PUSH_KEY]]);
    });

    test('withdrawn facts, closed promises and deleted pages leave the count; the wording names the window; zero says nothing', async () => {
      const [first, second, third] = [await insertFact('Bob owns a red canoe'), await insertFact('Bob plays chess'), await insertFact('Bob speaks Portuguese')];
      const [loop] = await engine.executeRaw<{ id: number | string }>(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, detector)
        VALUES ($1, 'promise-push-live', 'commitment_owed_to_me', $2, 'Bob will call back', 'llm_extract') RETURNING id`, [SRC, ENTITY]);
      await importFromContent(engine, 'people/hal-example', page('person', 'Hal Example', 'Hal is a stub.'), { sourceId: SRC });
      const stub = await engine.readPageSnapshot('people/hal-example', { sourceId: SRC });
      await local('put_page', { slug: 'people/hal-example', expected_revision: stub!.revision,
        content: page('person', 'Hal Example', 'Hal repairs bicycles.', [`enriched_at: ${new Date().toISOString()}`, 'enriched_by: cli:enrich']) });
      await derive();

      const before = await startLine();
      expect(before).toContain('the brain has 5 things to show the user');

      for (const id of [second, third]) {
        expect((await dispatchToolCall(engine, 'forget_fact', { id }, { remote: false, sourceId: SRC })).isError).not.toBe(true);
      }
      await engine.executeRaw("UPDATE open_loops SET status = 'done' WHERE id = $1", [loop!.id]);
      const hal = await engine.readPageSnapshot('people/hal-example', { sourceId: SRC });
      await local('delete_page', { slug: 'people/hal-example', expected_revision: hal!.revision });
      await derive();

      const after = await startLine();
      expect(after).toContain('the brain has 1 thing to show the user');
      expect(after).toContain('I learned 1 thing since we last talked; want them?');
      const view = await local('learned', {}) as LearnedView;
      expect(view.items.map(i => i.text)).toEqual(['Bob owns a red canoe']);
      expect(await startLine()).not.toContain('Nightly learning');
      void first;
    });

    test('with nothing waiting, session start skips the count query, whose plan alone takes about 100 ms', async () => {
      const statements: string[] = [];
      const recording = new Proxy(engine, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== 'function') return value;
          if (key !== 'executeRaw') return value.bind(target);
          return (sql: string, ...rest: unknown[]) => { statements.push(sql); return value.call(target, sql, ...rest); };
        },
      }) as BrainEngine;
      expect(await learnedPushLine(recording, SRC)).toBeNull();
      expect(statements.some(sql => sql.includes('learning_items'))).toBe(true);
      expect(statements.filter(sql => sql.includes('open_loops'))).toEqual([]);

      await insertFact('Bob owns a red canoe');
      await derive();
      expect((await learnedPushLine(recording, SRC))?.count).toBe(1);
      expect(statements.filter(sql => sql.includes('open_loops'))).toHaveLength(1);
    });

    test('the count query runs with JIT off, so a large ledger stays fast', async () => {
      await insertFact('Bob owns a red canoe');
      await derive();
      const original = engine.executeRaw.bind(engine);
      let seen: boolean | undefined;
      (engine as unknown as { executeRaw: typeof engine.executeRaw }).executeRaw = async (sql, params, opts) => {
        if (sql.includes('array_agg') && sql.includes('learning_items')) seen = opts?.jitOff;
        return original(sql, params, opts);
      };
      try {
        expect((await learnedPushLine(engine, SRC))?.count).toBe(1);
      } finally {
        (engine as unknown as { executeRaw: typeof engine.executeRaw }).executeRaw = original;
      }
      expect(seen).toBe(true);
    });
  });
}
