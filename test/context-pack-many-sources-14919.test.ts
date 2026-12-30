/**
 * #14919: a name costs the same database reads however many sources the caller reads.
 *
 * 1. Protects: `entity` and `context_pack` look a name up in every readable source with the same statements for 13
 *    sources as for 3, whether the name is there, missing or kept from the reader (what a missed `entity` adds, its
 *    name-variant guesses and the mention index's own counts, still goes source by source); `gbrain call` reads the settings
 *    table once per read; `context_pack` takes `source_ids` with the checks a `source_id` gets, home first; and the
 *    pack's reads that run ahead change neither its answer nor its order, whichever read comes back first.
 * 2. Fails when: a lookup read turns per source again (13 sources cost 20 to 40 statements more per name), a read run
 *    through handleToolCall reads settings one by one, a listed source outside the grant is read, or a pack takes its
 *    cards in the order they were read.
 * 3. Seams: the PGLite statement counter and the Postgres wire trace (test/helpers/statement-counter.ts); the Postgres
 *    arm also runs in test/e2e/context-pack-many-sources-14919-postgres.test.ts. Made-up names only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const LAST = 'src-12';
const ALL = ['default', ...Array.from({ length: 12 }, (_, i) => `src-${String(i + 1).padStart(2, '0')}`)];
const FEW = ['default', 'src-01', LAST];
const PEOPLE = ['Alice', 'Bob', 'Carol', 'Dana', 'Erin', 'Frank', 'Grace', 'Heidi'].map((n) => `${n} Example`);
const home = mkdtempSync(join(tmpdir(), 'gbrain-many-sources-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const sent = (records: StatementRecord[]) => records.filter((r) => r.kind === 'execute' || r.kind === 'simple').map((r) => r.sql.replace(/\s+/g, ' ').trim()).sort();
const statements = (records: StatementRecord[]) => sent(records).length;
const slugOf = (title: string) => `people/${title.toLowerCase().replace(/ /g, '-')}`;

/** The engine with every read held a different time, so what is sent first is not what comes back first. */
function jittered(engine: BrainEngine, seed: number, waiting: boolean): BrainEngine {
  let s = seed;
  const capabilities = waiting ? new Set([...engine.capabilities!].filter((c) => c !== 'single_owner')) : engine.capabilities;
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'capabilities') return capabilities;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (!/^(executeRaw|resolveAliases|search|list|read|get)/.test(String(prop))) return value.bind(target);
      return (...args: unknown[]) => {
        const answer = value.apply(target, args);
        if (!(answer instanceof Promise)) return answer;
        s = (s * 48271) % 2147483647;
        return answer.finally(() => Bun.sleep(s % 9));
      };
    },
  });
}

for (const backend of testBackends()) {
  describe(`a name looked up across many sources (${backend})`, () => {
    const trace = join(home, `trace-${backend}.jsonl`);
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let counted: (run: () => Promise<unknown>) => Promise<StatementRecord[]>;

    /** The shortest of three runs: a check the process repeats after some seconds only ever adds statements, while a read per source is in every run. */
    const least = async (run: () => Promise<unknown>) => {
      const runs = [await counted(run), await counted(run), await counted(run)];
      return runs.reduce((a, b) => (b.length < a.length ? b : a));
    };

    const call = async (op: string, params: Record<string, unknown>, sources: string[], on: BrainEngine = engine) => {
      const out = await dispatchToolCall(on, op, params, { remote: true, transport: 'stdio', sourceId: 'default', localFederatedSourceIds: sources });
      return JSON.parse((out.content[0] as { text: string }).text);
    };

    beforeAll(async () => {
      await withEnv(backend === 'postgres' ? { GBRAIN_SQL_TRACE: trace, GBRAIN_SQL_TRACE_LABEL: 'many-sources' } : {}, async () => {
        if (backend === 'pglite') {
          const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect();
          counted = async (run) => { const counter = countPgliteStatements(lite); try { await run(); } finally { counter.stop(); } return counter.records; };
        } else {
          ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
          let marks = 0;
          const mark = async () => {
            await Bun.sleep(250); // a read's COMMIT may still be on its way when its answer is used
            const sql = `SELECT 'mark ${++marks}'`;
            await engine.executeRaw(sql);
            return sql;
          };
          counted = async (run) => {
            const from = await mark();
            await run();
            const to = await mark();
            const at = (records: StatementRecord[], sql: string) => records.findIndex((r) => r.sql === sql);
            for (let waited = 0; waited < 30_000; waited += 100) { // the trace is written every second
              const records = readSqlTrace(trace);
              if (at(records, to) >= 0) return records.slice(at(records, from) + 1, at(records, to));
              await Bun.sleep(100);
            }
            throw new Error('the statement trace was not written');
          };
        }
      });
      for (const id of ALL) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`, [id]);
      const put = (sourceId: string, title: string, body: string, fm: string[] = []) =>
        importFromContent(engine, slugOf(title), ['---', 'type: person', `title: ${title}`, ...fm, '---', '', body].join('\n'), { sourceId, noEmbed: true });
      for (const [i, title] of PEOPLE.entries()) await put(ALL[(i * 5) % ALL.length]!, title, `${title} runs project ${i}.`);
      await put(LAST, 'Zoe Example', 'Zoe Example keeps the archive.', ['aliases: ["Zed Example"]']);
      await put(LAST, 'Hidden Example', 'canaryhiddenpage', ['visibility: private']);
      await put('src-02', 'Sam Example', 'Sam of source two.');
      await put('src-07', 'Sam Example', 'Sam of source seven.');
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'src-11'`);
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ($1, 'people/zoe-example', 'Zoe signed the lease', 'fact', 'world', 'fixture')`, [LAST]);
      // A process counts its pages for the health notices once, behind its first answers: let that finish before counting.
      for (const [op, params] of [['entity', { name: 'Zoe Example' }], ['context_pack', { entities: ['Zoe Example'] }]] as const) await call(op, params, ALL);
      while ((await counted(() => Bun.sleep(500))).length > 0);
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);

    test('13 sources cost the statements 3 do, for a name found, found by its alias, missing or kept from the reader', async () => {
      for (const [op, params] of [
        ['entity', { name: 'Zoe Example' }], ['entity', { name: 'Zed Example' }],
        ['entity', { names: ['Zoe Example', 'Nobody Example'], variants: false }],
        ['context_pack', { entities: ['Zoe Example'] }], ['context_pack', { entities: ['Zed Example'] }],
        ['context_pack', { entities: ['Nobody Example'] }], ['context_pack', { entities: ['Hidden Example'] }],
      ] as const) {
        await call(op, params, ALL); // warms what a process reads once
        const few = await least(() => call(op, params, FEW));
        const many = await least(() => call(op, params, ALL));
        expect({ op, params, sent: sent(many) }).toEqual({ op, params, sent: sent(few) });
      }
    }, 480_000);

    test('a name kept from the reader costs what a missing one does, in the last of 13 sources too', async () => {
      const cost = async (name: string) => { await call('context_pack', { entities: [name] }, ALL); return statements(await least(() => call('context_pack', { entities: [name] }, ALL))); };
      expect(await cost('Hidden Example')).toBe(await cost('Nobody Example'));
      expect(JSON.stringify(await call('context_pack', { entities: ['Hidden Example', 'Zoe Example'] }, ALL))).not.toContain('canaryhiddenpage');
    }, 180_000);

    test('gbrain call reads the settings table once for a pack', async () => {
      const run = () => handleToolCall(engine, 'context_pack', { entities: PEOPLE.slice(0, 3) }, { sourceId: 'default', localFederatedSourceIds: ALL });
      await run();
      const reads = (await least(run)).filter((r) => /\bFROM config\b/.test(r.sql)).map((r) => r.sql.replace(/\s+/g, ' '));
      expect(reads.length).toBe(1);
    }, 60_000);

    test('source_ids reads only the named sources, home first and then by id', async () => {
      const cards = async (params: Record<string, unknown>) => (await call('context_pack', { entities: ['Sam Example', 'Zoe Example'], ...params }, ALL)).cards.map((c: { source_id: string; slug: string }) => `${c.source_id}:${c.slug}`);
      expect(await cards({})).toEqual(['src-02:people/sam-example', `${LAST}:people/zoe-example`]);
      expect(await cards({ source_ids: ['src-07', 'src-02'] })).toEqual(['src-02:people/sam-example']);
      expect(await cards({ source_ids: ['src-07', LAST] })).toEqual(['src-07:people/sam-example', `${LAST}:people/zoe-example`]);
      expect(await cards({ source_ids: ['src-02', 'src-07'], prefer_source_id: 'src-07' })).toEqual(['src-07:people/sam-example']);
      expect(await cards({ source_ids: ['src-02', 'src-07'], source_id: 'src-07' })).toEqual(['src-07:people/sam-example']);
      expect(await cards({ source_ids: [] })).toEqual(await cards({}));
      const alone = await handleToolCall(engine, 'context_pack', { entities: 'Sam Example', source_ids: ['src-07'] }, { sourceId: 'src-02', localFederatedSourceIds: ALL }) as { cards: Array<{ source_id: string }> };
      expect(alone.cards.map((c) => c.source_id)).toEqual(['src-07']);
    }, 60_000);

    test('source_ids refuses what a source_id refuses: outside the grant, archived, and a pin the list leaves out', async () => {
      const code = async (params: Record<string, unknown>, grant?: string[]) => {
        const out = await dispatchToolCall(engine, 'context_pack', { entities: ['Zoe Example'], ...params }, { remote: true, transport: 'http', sourceId: 'default',
          auth: { token: 't', clientId: 'c', scopes: ['read'], allowedSources: grant ?? ['default', 'src-11', LAST] } } as never);
        const body = JSON.parse((out.content[0] as { text: string }).text);
        return out.isError ? body.code : body.cards.length;
      };
      expect(await code({ source_ids: ['default', LAST] })).toBe(1);
      expect(await code({ source_ids: ['default', LAST] }, ['default'])).toBe('scope_denied');
      expect(await code({ source_id: LAST }, ['default'])).toBe('scope_denied');
      expect(await code({ source_ids: ['default', 'src-11'] })).toBe('not_found');
      for (const params of [{ source_ids: ['default'], source_id: LAST }, { source_ids: ['__all__'] }, { source_ids: ['Bad Id!'] }]) expect(await code(params)).toBe('invalid_params');
    }, 60_000);

    test('reads that run ahead change neither the pack nor its order', async () => {
      const params = { entities: [...PEOPLE.slice(0, 5), 'Sam Example', 'archive', 'Hidden Example'], budget_tokens: 900 };
      const plain = await call('context_pack', params, ALL, jittered(engine, 1, false));
      expect(plain.cards.map((c: { title: string }) => c.title).slice(0, 6)).toEqual([...PEOPLE.slice(0, 5), 'Sam Example']);
      for (const seed of [1, 7, 23, 101]) expect(await call('context_pack', params, ALL, jittered(engine, seed, true))).toEqual(plain);
    }, 120_000);
  });
}
