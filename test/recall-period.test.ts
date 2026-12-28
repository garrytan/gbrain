/**
 * recall over a period: with `until`, the pages dated from `since` to `until` come first and the normal results follow.
 * What held in the period can stand on a page dated outside it (a person's page) or in an older fact, so neither is left
 * out. Without `until` nothing changes: `since` limits only the facts. Where `until` could only be ignored, it is refused.
 *
 * Both engines: PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { periodFirst } from '../src/core/ops/recall-collapse.ts';
import type { SearchResult } from '../src/core/types.ts';
import { runRecall } from '../src/commands/recall.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const ENTITY = 'companies/acme-example';
const QUESTION = 'what happened with Acme Example from May to August 2025';
const PAGES: Array<[string, string]> = [['meetings/acme-march', '2025-03-10'], ['meetings/acme-may', '2025-05-01'], ['meetings/acme-august', '2025-08-31'], ['meetings/acme-november', '2025-11-20']];
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test('pages found by redirect or alias, which carry no chunk id, stay apart', () => {
  const row = (slug: string, chunk_id: number) => ({ slug, chunk_id, source_id: 'default' }) as SearchResult;
  const merged = periodFirst([row('meetings/a', 0), row('meetings/b', 7)], [row('people/c', 0), row('meetings/b', 7), row('meetings/a', 0), row('people/d', 0)], 10);
  expect(merged.map(r => r.slug)).toEqual(['meetings/a', 'meetings/b', 'people/c', 'people/d']);
});

for (const kind of testBackends()) {
  describe(`recall over a period (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let dims = 1536;
    const ctx = (remote: boolean) => ({ engine, config: {} as GBrainConfig, logger, dryRun: false, remote, transport: 'stdio', sourceId: 'default', emitNotice: () => {} }) as unknown as OperationContext;
    const recall = async (p: R, remote = true) => (await operationsByName.recall.handler(ctx(remote), p)) as R;
    const pagesOf = (r: R) => [...new Set((r.results ?? []).map((x: R) => x.slug as string).filter((s: string) => s.startsWith('meetings/')))];
    const factsOf = (r: R) => (r.facts as R[]).map(f => String(f.fact).match(/Oslo|Lisbon|Porto/)?.[0]).filter(Boolean).sort();
    const setKey = (on: boolean) => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: dims, env: on ? { OPENAI_API_KEY: 'sk-fake' } : {} });
      __setEmbedTransportForTests(on ? (async (a: { values: string[] }) => ({ embeddings: a.values.map(() => Array.from({ length: dims }, () => 1 / Math.sqrt(dims))) })) as never : null);
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect();
      }
      const [col] = await engine.executeRaw<{ dims: number }>(`SELECT a.atttypmod AS dims FROM pg_attribute a WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding'`);
      dims = Number(col!.dims);
      setKey(true);
      await engine.putPage(ENTITY, { type: 'company', title: 'Acme Example', compiled_truth: 'A supplier.' });
      for (const [slug, day] of PAGES) {
        const text = `Acme Example happened to meet us about the contract, ${slug}.`;
        await importFromContent(engine, slug, `---\ntype: meeting\ntitle: Acme Example ${day}\ndate: ${day}\n---\n\n${text}\n`, { sourceId: 'default' });
      }
      for (const [city, day] of [['Oslo', '2024-02-01'], ['Lisbon', '2025-06-15'], ['Porto', '2025-12-01']]) {
        await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source) VALUES ('default', $1, $2, 'fact', 'world', $3::timestamptz, 'test')`, [ENTITY, `Acme Example has its office in ${city}`, `${day}T00:00:00Z`]);
      }
    }, 180_000);
    afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await close?.(); });

    for (const keyed of [true, false]) {
      test(`the pages of the period come first, both days included, and the others follow (${keyed ? 'with' : 'without'} an embedding key)`, async () => {
        setKey(keyed);
        const all = PAGES.map(p => p[0]).sort();
        const normal = pagesOf(await recall({ query: 'Acme Example contract' }));
        expect([...normal].sort()).toEqual(all);
        const period = pagesOf(await recall({ query: 'Acme Example contract', since: '2025-05-01', until: '2025-08-31' }));
        expect(period.slice(0, 2).sort()).toEqual(['meetings/acme-august', 'meetings/acme-may']);
        expect(period.slice(2)).toEqual(normal.filter(s => !period.slice(0, 2).includes(s)));
        expect(pagesOf(await recall({ query: 'Acme Example contract', until: '2025-04-30' }))[0]).toBe('meetings/acme-march');
        expect(pagesOf(await recall({ query: 'Acme Example contract', since: '2025-08-01' }))).toEqual(normal);
      });
    }

    test('a question searches the pages of the period too', async () => {
      setKey(true);
      expect(pagesOf(await recall({ question: QUESTION, since: '2025-05-01', until: '2025-08-31' })).slice(0, 2).sort()).toEqual(['meetings/acme-august', 'meetings/acme-may']);
    });

    test('a small limit goes to the pages of the period', async () => {
      setKey(false);
      const r = await recall({ query: 'Acme Example contract', since: '2025-05-01', until: '2025-08-31', limit: 2 });
      expect(r.results.length).toBe(2);
      expect(pagesOf(r).sort()).toEqual(['meetings/acme-august', 'meetings/acme-may']);
    });

    test('with until the facts keep their whole history; since alone still limits them', async () => {
      setKey(true);
      for (const remote of [true, false]) {
        expect(factsOf(await recall({ query: 'Acme Example office', since: '2025-05-01', until: '2025-08-31' }, remote))).toEqual(['Lisbon', 'Oslo', 'Porto']);
        expect(factsOf(await recall({ query: 'Acme Example office', since: '2025-05-01' }, remote))).toEqual(['Lisbon', 'Porto']);
      }
    });

    test('a blank until counts as not given', async () => {
      setKey(true);
      for (const until of ['', '  ']) {
        expect(factsOf(await recall({ query: 'Acme Example office', since: '2025-05-01', until }))).toEqual(['Lisbon', 'Porto']);
        expect(factsOf(await recall({ entity: ENTITY, since: '2025-05-01', until }))).toEqual(['Lisbon', 'Porto']);
      }
    });

    test('until is refused where it could only be ignored, with a call that works', async () => {
      for (const p of [{ entity: ENTITY, since: '2025-05-01', until: '2025-08-31' }, { until: '2025-08-31' }, { query: 'Acme Example', supersessions: true, until: '2025-08-31' }]) {
        const e = await recall(p).then(() => null, (x: unknown) => x as OperationError);
        expect(e?.code).toBe('invalid_params');
        const { until: _u, ...rest } = p;
        expect((e as unknown as { fix: R }).fix.mcp).toEqual({ tool: 'recall', arguments: rest });
      }
      const bad = await recall({ query: 'Acme Example', until: 'soonish' }).then(() => null, (x: unknown) => x as OperationError);
      expect(bad?.code).toBe('invalid_params');
    });

    test('gbrain recall passes --until on', async () => {
      setKey(false);
      let out = ''; const write = process.stdout.write;
      process.stdout.write = ((s: string) => { out += s; return true; }) as typeof process.stdout.write;
      try { await runRecall(engine, ['--query', 'Acme Example contract', '--since', '2025-05-01', '--until', '2025-08-31', '--json']); } finally { process.stdout.write = write; }
      expect(pagesOf(JSON.parse(out)).slice(0, 2).sort()).toEqual(['meetings/acme-august', 'meetings/acme-may']);
    });
  });
}
