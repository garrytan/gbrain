/**
 * #13246 / #9543: whoknows and find_experts name only people whose page clearly
 * supports the topic, say so when nobody does, and never drop a right person
 * because the reranker gave no score. The local command searches federated
 * sources. Every name and count comes from pages the caller may read.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests, __setRerankTransportForTests } from '../src/core/ai/gateway.ts';
import { findExperts, runWhoknows, type WhoknowsResult } from '../src/commands/whoknows.ts';
import { runEvalWhoknows } from '../src/commands/eval-whoknows.ts';
import { expertMatchNotice, expertSimilarityFloor, strongExpertMatch, type ExpertMatchSummary } from '../src/core/search/expert-match.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-small'; // similarity line 0.37 at 1536
const [HOME, SHARED, APART] = ['clear-home', 'clear-shared', 'clear-apart'];
const SOURCES = [HOME, SHARED, APART];

/** Each topic has its own axis, so a page's similarity to it is the number the page was given. */
const TOPICS = {
  clinics: 'helping clinics pass safety inspections',
  pottery: 'medieval pottery restoration',
  falcons: 'zyxfalconry breeding',
} as const;
type Topic = keyof typeof TOPICS;
const AXES = Object.keys(TOPICS) as Topic[];

const vector = (similarity: Partial<Record<Topic, number>>, own: number): Float32Array => {
  const v = new Float32Array(DIMS);
  let rest = 1;
  for (const [topic, value] of Object.entries(similarity)) { v[AXES.indexOf(topic as Topic)] = value; rest -= value * value; }
  v[100 + own] = Math.sqrt(rest);
  return v;
};

const captured = async (run: () => Promise<unknown>): Promise<{ out: string; err: string }> => {
  const out: string[] = []; const err: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
  try { await run(); } finally { console.log = log; console.error = error; }
  return { out: out.join('\n'), err: err.join('\n') };
};

describe('what makes a match strong', () => {
  test('all the topic\'s words do, some of them do not', () => {
    expect(strongExpertMatch([{ keyword_hit: true }], null)).toBe('words');
    expect(strongExpertMatch([{ keyword_hit: true, keyword_relaxed: true }], null)).toBeNull();
  });

  test('a reranker score decides at 0.45, also over a high similarity', () => {
    expect(strongExpertMatch([{ rerank_score: 0.45, cosine: 0.1 }], 0.37)).toBe('reranker');
    expect(strongExpertMatch([{ rerank_score: 0.44, cosine: 0.9 }], 0.37)).toBeNull();
    expect(strongExpertMatch([{ rerank_score: 0, cosine: 0.9 }], 0.37)).toBeNull();
  });

  test('a missing reranker score is not a low one: similarity decides', () => {
    for (const rerank_score of [undefined, NaN]) {
      expect(strongExpertMatch([{ rerank_score, cosine: 0.37 }], 0.37)).toBe('similarity');
      expect(strongExpertMatch([{ rerank_score, cosine: 0.36 }], 0.37)).toBeNull();
    }
    expect(strongExpertMatch([{ rerank_score: 0.2, rerank_score_kind: 'rubric', cosine: 0.5 }], 0.37)).toBe('similarity');
  });

  test('any row of the page can carry the evidence', () => {
    expect(strongExpertMatch([{ rerank_score: 0.1 }, { rerank_score: 0.8 }], null)).toBe('reranker');
    expect(strongExpertMatch([{ cosine: 0.1 }, { keyword_hit: true }], null)).toBe('words');
  });

  test('a model or vector width nobody measured has no similarity line', () => {
    expect(expertSimilarityFloor(MODEL, DIMS)).toBe(0.37);
    expect(expertSimilarityFloor(MODEL, 512)).toBeNull();
    expect(expertSimilarityFloor('ollama:unmeasured-example', 768)).toBeNull();
    expect(expertSimilarityFloor('constructor', DIMS)).toBeNull();
    expect(expertSimilarityFloor(undefined, undefined)).toBeNull();
    expect(strongExpertMatch([{ cosine: 0.99 }], null)).toBeNull();
  });

  test('the notice says who is left out and when nobody clearly matches', () => {
    const say = (strong: number, weak_listed: number, weak_left_out: number, search_capped = false) => expertMatchNotice({ strong, weak_listed, weak_left_out, search_capped });
    expect(say(2, 0, 0)).toBeNull();
    expect(say(0, 0, 0)).toBeNull();
    expect(say(1, 0, 1)).toBe('1 weaker match was left out.');
    expect(say(1, 0, 40, true)).toBe('At least 40 weaker matches were left out.');
    expect(say(0, 1, 0)).toBe('Nobody clearly matches. The closest page is listed and marked weak.');
    expect(say(0, 3, 4)).toBe('Nobody clearly matches. The 3 closest pages are listed and marked weak. 4 weaker matches were left out.');
  });
});

for (const kind of ['pglite', 'postgres'] as const) {
  const suite = kind === 'postgres' && !process.env.DATABASE_URL ? describe.skip : describe;
  suite(`${kind}: whoknows lists clear matches`, () => {
    let engine: BrainEngine;
    let dir: string;
    let pages = 0;
    const CONFIG = ['embedding_model', 'embedding_dimensions', 'sources.default'];
    const savedConfig = new Map<string, string | null>();

    const keys = (rerank: boolean) => configureGateway({
      embedding_model: MODEL, embedding_dimensions: DIMS, reranker_model: 'voyage:rerank-3-lite',
      env: { OPENAI_API_KEY: 'test-local-key', ...(rerank ? { VOYAGE_API_KEY: 'test-local-key' } : {}) },
    });

    async function person(slug: string, text: string, similarity: Partial<Record<Topic, number>>, opts: { source?: string; private?: boolean } = {}) {
      const sourceId = opts.source ?? HOME;
      await engine.putPage(slug, { type: 'person', title: slug.split('/')[1]!, compiled_truth: text, frontmatter: opts.private ? { visibility: 'private' } : {} }, { sourceId });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text, embedding: vector(similarity, pages++), model: MODEL, token_count: 12 }], { sourceId });
    }

    async function experts(topic: Topic, opts: Partial<Parameters<typeof findExperts>[1]> = {}) {
      let summary: ExpertMatchSummary | undefined;
      const rows = await findExperts(engine, { topic: TOPICS[topic], sourceId: HOME, ...opts, onMatches: s => { summary = s; } });
      return { rows, slugs: rows.map(r => r.slug), summary: summary! };
    }

    async function remote(topic: Topic, extra: Partial<DispatchOpts> = {}) {
      const res = await dispatchToolCall(engine, 'find_experts', { topic: TOPICS[topic] }, { remote: true, transport: 'stdio', sourceId: HOME, ...extra });
      expect(res.isError).not.toBe(true);
      return {
        rows: JSON.parse(res.content[0]!.text) as WhoknowsResult[],
        notice: res.content.slice(1).map(c => c.text).find(t => t.startsWith('[gbrain notice expert_matches ')),
        all: JSON.stringify(res),
      };
    }

    const local = (args: string[], source: string | undefined) => captured(() => withEnv(
      { GBRAIN_HOME: join(dir, 'home'), GBRAIN_SOURCE: source }, () => runWhoknows(engine, args)));

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'gbrain-clear-matches-'));
      keys(false);
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map((value) => {
          const v = new Array<number>(DIMS).fill(0);
          const axis = AXES.findIndex(t => value.includes(TOPICS[t]));
          v[axis < 0 ? 99 : axis] = 1;
          return v;
        }),
      })) as never);
      engine = kind === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
      if (kind === 'postgres') assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      await engine.connect(kind === 'postgres' ? { database_url: process.env.DATABASE_URL! } : {});
      await engine.initSchema();
      for (const key of CONFIG) savedConfig.set(key, await engine.getConfig(key));
      await engine.setConfig('embedding_model', MODEL);
      await engine.setConfig('embedding_dimensions', String(DIMS));
      for (const source of SOURCES) {
        await engine.executeRaw(
          'INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb) ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config',
          [source, JSON.stringify({ federated: source !== APART })]);
      }
    }, 120_000);

    beforeEach(async () => {
      keys(false);
      __setRerankTransportForTests(null);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', [SOURCES]);
      await engine.setConfig('sources.default', HOME);
    });

    afterAll(async () => {
      __setEmbedTransportForTests(null);
      __setRerankTransportForTests(null);
      try {
        await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', [SOURCES]);
        await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [SOURCES]);
        for (const [key, value] of savedConfig) {
          if (value === null) await engine.executeRaw('DELETE FROM config WHERE key = $1', [key]);
          else await engine.setConfig(key, value);
        }
      } finally {
        await engine.disconnect();
        resetGateway();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    test('a strong match stands alone and the weaker ones are only counted', async () => {
      await person('people/dana-example', 'Prepares hospital wards for the regulator.', { clinics: 0.56 });
      await person('people/erin-example', 'Runs a bakery.', { clinics: 0.2 });
      await person('people/finn-example', 'Paints houses.', { clinics: 0.1 });
      const { rows, summary } = await experts('clinics');
      expect(rows.map(r => [r.slug, r.match, r.match_by])).toEqual([['people/dana-example', 'strong', 'similarity']]);
      expect(summary).toEqual({ strong: 1, weak_listed: 0, weak_left_out: 2, search_capped: false });
      expect((await remote('clinics')).notice).toContain('2 weaker matches were left out.');
    });

    test('nobody clearly matches: at most three pages, each marked weak, and both surfaces say so', async () => {
      for (const [i, similarity] of [0.05, 0.1, 0.2, 0.3, 0.36].entries()) await person(`people/weak-${i}-example`, `Works on topic number ${i}.`, { pottery: similarity });
      const { rows, summary } = await experts('pottery');
      expect(rows).toHaveLength(3);
      expect(rows.every(r => r.match === 'weak' && r.match_by === null)).toBe(true);
      expect(rows[0]!.slug).toBe('people/weak-4-example');
      expect(summary).toEqual({ strong: 0, weak_listed: 3, weak_left_out: 2, search_capped: false });
      expect((await experts('pottery', { limit: 1 })).rows).toHaveLength(1);

      const mcp = await remote('pottery');
      expect(mcp.rows.map(r => r.match)).toEqual(['weak', 'weak', 'weak']);
      expect(mcp.notice).toContain('why: Nobody clearly matches.');

      const human = await local([TOPICS.pottery], undefined);
      expect(human.out).toStartWith('Nobody clearly matches.');
      expect(human.out.match(/\(weak match\)/g)).toHaveLength(3);
      const json = await local([TOPICS.pottery, '--json'], undefined);
      expect((JSON.parse(json.out) as WhoknowsResult[]).map(r => r.match)).toEqual(['weak', 'weak', 'weak']);
      expect(json.err).toContain('Nobody clearly matches.');
    });

    test('the closest weak page is listed even when it has not been touched for years', async () => {
      await person('people/closest-example', 'Works on topic number nine.', { pottery: 0.36 });
      await engine.executeRaw("UPDATE pages SET effective_date = '2016-01-01', updated_at = '2016-01-01' WHERE slug = 'people/closest-example' AND source_id = $1", [HOME]);
      for (const i of [1, 2, 3, 4]) await person(`people/fresh-${i}-example`, `Works on topic number ${i}.`, { pottery: 0.1 + i / 100 });
      const { rows } = await experts('pottery');
      expect(rows).toHaveLength(3);
      expect(rows[0]!.slug).toBe('people/closest-example');
      expect(rows[0]!.score).toBeLessThan(rows[1]!.score);
    });

    test('with a reranker, the closest weak page is the one it scored highest', async () => {
      await person('people/similar-example', 'LOWSCORE similar wording, wrong person.', { pottery: 0.36 });
      await person('people/better-example', 'BETTER nearer in meaning.', { pottery: 0.1 });
      keys(true);
      __setRerankTransportForTests(async (_url, init) => {
        const { documents } = JSON.parse(String(init.body)) as { documents: string[] };
        return Response.json({ object: 'list', data: documents.map((d, index) => ({ index, relevance_score: d.includes('BETTER') ? 0.4 : 0.1 })), usage: { total_tokens: 1 } });
      });
      expect((await experts('pottery')).rows.map(r => [r.slug, r.match])).toEqual([['people/better-example', 'weak'], ['people/similar-example', 'weak']]);
    });

    test('nobody at all is an empty list without a notice', async () => {
      const mcp = await remote('pottery');
      expect(mcp.rows).toEqual([]);
      expect(mcp.all).not.toContain('Nobody clearly matches');
    });

    test('the reranker decides where it gave a score, and a page it gave none keeps its place', async () => {
      await person('people/low-example', 'LOWSCORE similar wording, wrong person.', { clinics: 0.6 });
      await person('people/high-example', 'HIGHSCORE the right person in other words.', { clinics: 0.2 });
      await person('people/unscored-example', 'UNSCORED the reranker left this one out.', { clinics: 0.56 });
      keys(true);
      let calls = 0;
      __setRerankTransportForTests(async (_url, init) => {
        calls++;
        const { documents } = JSON.parse(String(init.body)) as { documents: string[] };
        const score = (d: string) => d.includes('HIGHSCORE') ? 0.7 : 0.1;
        return Response.json({ object: 'list', data: documents.flatMap((d, index) => d.includes('UNSCORED') ? [] : [{ index, relevance_score: score(d) }]), usage: { total_tokens: 1 } });
      });
      const { rows, summary } = await experts('clinics');
      expect(calls).toBeGreaterThan(0);
      expect(Object.fromEntries(rows.map(r => [r.slug, r.match_by]))).toEqual({ 'people/high-example': 'reranker', 'people/unscored-example': 'similarity' });
      expect(summary.weak_left_out).toBe(1);
    });

    test('a reranker that fails removes nobody', async () => {
      await person('people/dana-example', 'Prepares hospital wards for the regulator.', { clinics: 0.56 });
      keys(true);
      __setRerankTransportForTests(async () => new Response('down', { status: 503 }));
      expect((await experts('clinics')).rows.map(r => [r.slug, r.match])).toEqual([['people/dana-example', 'strong']]);
    });

    test('a brain on a model nobody measured counts by words only', async () => {
      await person('people/dana-example', 'Prepares hospital wards for the regulator.', { clinics: 0.56 });
      await engine.setConfig('embedding_model', 'openai:text-embedding-unmeasured');
      await engine.executeRaw("UPDATE content_chunks SET model = 'openai:text-embedding-unmeasured'");
      configureGateway({ embedding_model: 'openai:text-embedding-unmeasured', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-local-key' } });
      try {
        const { rows } = await experts('clinics');
        expect(rows.map(r => [r.slug, r.match])).toEqual([['people/dana-example', 'weak']]);
      } finally { await engine.setConfig('embedding_model', MODEL); }
    });

    test('without any key, a page with some of the words is listed as weak and one with all of them is strong', async () => {
      await person('people/some-example', 'Collects pottery.', {});
      configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: {} });
      expect((await experts('pottery')).rows.map(r => [r.slug, r.match])).toEqual([['people/some-example', 'weak']]);
      await person('people/all-example', 'Leads medieval pottery restoration at a museum.', {});
      const { rows, summary } = await experts('pottery');
      expect(rows.map(r => [r.slug, r.match_by])).toEqual([['people/all-example', 'words']]);
      expect(summary.weak_listed).toBe(0);
    });

    test('a remote caller never sees a private page named, counted or changing the answer', async () => {
      await person('people/weak-example', 'Works on something else.', { pottery: 0.2 });
      await person('people/other-example', 'Works on another thing.', { clinics: 0.2 });
      const before = await remote('pottery');
      expect(before.notice).toContain('The 2 closest pages');
      await person('people/hidden-strong-example', 'Leads medieval pottery restoration at a museum.', { pottery: 0.9 }, { private: true });
      await person('people/hidden-weak-example', 'Works on a hidden thing.', { pottery: 0.25 }, { private: true });
      const after = await remote('pottery');
      expect(after.rows.map(r => [r.slug, r.match])).toEqual(before.rows.map(r => [r.slug, r.match]));
      expect(after.notice).toBe(before.notice);
      expect(after.all).not.toContain('hidden');
      const owner = await experts('pottery');
      expect(owner.slugs).toEqual(['people/hidden-strong-example']);
      expect(owner.summary.weak_left_out).toBe(3);
    });

    test('the local command searches federated sources and GBRAIN_SOURCE still narrows it', async () => {
      await person('people/home-example', 'Writes about zyxfalconry breeding at home.', { falcons: 0.6 });
      await person('people/shared-example', 'Writes about zyxfalconry breeding in the shared notes.', { falcons: 0.6 }, { source: SHARED });
      await person('people/apart-example', 'Writes about zyxfalconry breeding in a source kept apart.', { falcons: 0.6 }, { source: APART });
      const slugs = async (source: string | undefined) => (JSON.parse((await local([TOPICS.falcons, '--json'], source)).out) as WhoknowsResult[]).map(r => r.slug).sort();
      expect(await slugs(undefined)).toEqual(['people/home-example', 'people/shared-example']);
      expect(await slugs(HOME)).toEqual(['people/home-example']);
      const human = await local([TOPICS.falcons], undefined);
      expect(human.out).toContain(`[${SHARED}] people/shared-example`);
    });

    test('a remote caller reads the same sources as before', async () => {
      await person('people/home-example', 'Writes about zyxfalconry breeding at home.', { falcons: 0.6 });
      await person('people/shared-example', 'Writes about zyxfalconry breeding in the shared notes.', { falcons: 0.6 }, { source: SHARED });
      const { rows, all } = await remote('falcons', { localFederatedSourceIds: [HOME, SHARED] });
      expect(rows.map(r => r.slug)).toEqual(['people/home-example']);
      expect(all).not.toContain('shared-example');
    });

    test('eval whoknows: a topic nobody supports passes when only weak matches come back', async () => {
      await person('people/dana-example', 'Prepares hospital wards for the regulator.', { clinics: 0.56 });
      const fixture = join(dir, 'fixture.jsonl');
      writeFileSync(fixture, [
        { query: TOPICS.clinics, expected_top_3_slugs: ['people/dana-example'] },
        { query: TOPICS.pottery, expected_top_3_slugs: [], expect_no_match: true },
        { query: TOPICS.clinics, expected_top_3_slugs: [], expect_no_match: true },
      ].map(r => JSON.stringify(r)).join('\n') + '\n');
      const { out } = await captured(() => withEnv({ GBRAIN_HOME: join(dir, 'home'), GBRAIN_SOURCE: HOME }, () => runEvalWhoknows(engine, [fixture, '--skip-replay', '--json'])));
      expect((JSON.parse(out) as { quality: { rows: Array<{ hit: boolean }> } }).quality.rows.map(r => r.hit)).toEqual([true, true, false]);
    });
  });
}

describe('a thin client prints what the server said', () => {
  const row = (match?: string) => ({ slug: 'people/weak-example', source_id: 'default', title: 'Weak Example', type: 'person', score: 0.01, ...(match ? { match, match_by: null } : {}), factors: {} });
  const why = 'Nobody clearly matches. The closest page is listed and marked weak.';
  let server: ReturnType<typeof Bun.serve>;
  let home: string;
  let result: Record<string, unknown>;

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request): Promise<Response> {
        const base = `http://127.0.0.1:${server.port}`;
        const path = new URL(request.url).pathname;
        if (path === '/.well-known/oauth-authorization-server') return Response.json({ issuer: base, token_endpoint: `${base}/token` });
        if (path === '/token') return Response.json({ access_token: 'fixture', token_type: 'bearer', expires_in: 3600, scope: 'read' });
        if (path !== '/mcp' || request.method !== 'POST') return new Response(null, { status: 405 });
        const body = await request.json() as { id?: number; method: string; params?: { protocolVersion?: string } };
        if (body.id === undefined) return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'initialize'
          ? { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0.60.999.0' } }
          : result });
      },
    });
    home = mkdtempSync(join(tmpdir(), 'gbrain-clear-thin-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'fixture', oauth_client_secret: 'fixture' } }));
  });

  afterAll(async () => { await server.stop(true); rmSync(home, { recursive: true, force: true }); });

  const whoknows = () => runCli(['whoknows', 'medieval pottery restoration'], { home, cwd: home, env: { GBRAIN_NO_BANNER: '1', GBRAIN_SOURCE: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined }, timeoutMs: 30_000 });

  test('the notice and the weak mark', async () => {
    result = { content: [{ type: 'text', text: JSON.stringify([row('weak')]) }, { type: 'text', text: `[gbrain notice expert_matches kind=info]\nwhy: ${why}` }] };
    const { stdout } = await whoknows();
    expect(stdout).toStartWith(why);
    expect(stdout).toContain('people/weak-example — Weak Example (weak match)');
  }, 60_000);

  test('an older server without the notice or the mark still prints its rows', async () => {
    result = { content: [{ type: 'text', text: JSON.stringify([row()]) }] };
    const { stdout } = await whoknows();
    expect(stdout).toContain('people/weak-example — Weak Example');
    expect(stdout).not.toContain('weak match');
    expect(stdout).not.toContain('Nobody');
  }, 60_000);
});
