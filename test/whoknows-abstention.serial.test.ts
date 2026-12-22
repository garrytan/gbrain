import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { ChunkInput } from '../src/core/types.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { findExperts } from '../src/commands/whoknows.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import { readFixture, runEvalWhoknows } from '../src/commands/eval-whoknows.ts';
import { resolveWhoknowsFixturePath, whoknowsHealthCheck } from '../src/commands/doctor.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withEnv } from './helpers/with-env.ts';

function unitVec(indices: Array<[number, number]>, dim: number): Float32Array {
  const vec = new Float32Array(dim);
  let normSq = 0;
  for (const [, v] of indices) normSq += v * v;
  const norm = Math.sqrt(normSq) || 1;
  for (const [i, v] of indices) vec[i % dim] = v / norm;
  return vec;
}

const NO_RERANKER_ROWS = [
  { name: 'found by meaning alone', topic: 'helping clinics pass safety inspections', slug: 'people/dana-example', cosine: 0.56 },
  { name: 'topic words in different chunks', topic: 'payments licensing', slug: 'people/bob-example', cosine: 0.45 },
  { name: 'topic asked as a question', topic: 'who should I talk to about greenhouse robotics', slug: 'people/carol-example', cosine: 0.48 },
];

describe('whoknows recommendations and expect_no_match grading', () => {
  let engine: PGLiteEngine;
  let dir: string;
  let schemaDim: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-whoknows-abstain-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    await engine.setConfig('ai.models.embedding', 'openai:text-embedding-3-small');
    await engine.setConfig('embedding_model', 'openai:text-embedding-3-small');
    const dimRows = await engine.executeRaw<{ atttypmod: number }>(
      "SELECT atttypmod FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'",
    );
    schemaDim = dimRows[0]?.atttypmod ?? 1536;

    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Alice Example specializes in robotics hardware and actuator design.',
      timeline: '2026-01-01: Led robotics hardware team.',
    });
    const chunks: ChunkInput[] = [
      {
        chunk_index: 0,
        chunk_text: 'Alice Example specializes in robotics hardware and actuator design.',
        chunk_source: 'compiled_truth',
        embedding: unitVec([[0, 0.3], [1, 0.95]], schemaDim),
        model: 'openai:text-embedding-3-small',
        token_count: 12,
      },
    ];
    await installFixtureChunks(engine, 'people/alice-example', chunks);

    const people = [
      { slug: 'people/dana-example', title: 'Dana Example', texts: ['Prepares hospital wards for the regulator and closes the gaps before the visit.'] },
      { slug: 'people/bob-example', title: 'Bob Example', texts: ['Founder of a payments startup that issues cards.', 'Before that, six years running licensing at a bank.'] },
      { slug: 'people/carol-example', title: 'Carol Example', texts: ['Leads greenhouse robotics and crop imaging at Acme Farms.'] },
    ];
    for (const [i, { slug, title, texts }] of people.entries()) {
      const { cosine } = NO_RERANKER_ROWS[i]!;
      await engine.putPage(slug, { type: 'person', title, compiled_truth: texts.join('\n\n') });
      await installFixtureChunks(engine, slug, texts.map((chunk_text, chunk_index): ChunkInput => ({
        chunk_index,
        chunk_text,
        chunk_source: 'compiled_truth',
        embedding: unitVec([[10 + i, cosine], [20 + i, Math.sqrt(1 - cosine * cosine)]], schemaDim),
        model: 'openai:text-embedding-3-small',
        token_count: 12,
      })));
    }
  }, 120_000);

  afterAll(async () => {
    resetGateway();
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('returns the expert whose page holds the topic words', async () => {
    const supported = await findExperts(engine, { topic: 'robotics hardware', limit: 5 });
    expect(supported.map(r => r.slug)).toContain('people/alice-example');
  });

  test.each(NO_RERANKER_ROWS)('#13246: without a reranker score, recommends the right person first ($name)', async ({ topic, slug, cosine }) => {
    const queryVec = Array.from(unitVec([[10 + NO_RERANKER_ROWS.findIndex(r => r.topic === topic), 1]], schemaDim));
    let embedHits = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        embedHits++;
        return Response.json({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: queryVec }],
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 3, total_tokens: 3 },
        });
      },
    });
    try {
      await withEnv(
        {
          OPENAI_API_KEY: 'test-local-key',
          OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
          VOYAGE_API_KEY: undefined,
          GBRAIN_EMBEDDING_MODEL: 'openai:text-embedding-3-small',
          GBRAIN_EMBEDDING_DIMENSIONS: String(schemaDim),
        },
        async () => {
          configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: schemaDim, env: { ...process.env } });
          const raw = await hybridSearch(engine, topic, { types: ['person', 'company'], limit: 50, salience: 'off', recency: 'off' });
          const hit = raw.find(r => r.slug === slug);
          expect(hit?.cosine).toBeCloseTo(cosine, 4);
          expect(raw.every(r => r.rerank_score == null)).toBe(true);
          const experts = await findExperts(engine, { topic, limit: 5 });
          expect(embedHits).toBeGreaterThan(0);
          expect(experts[0]?.slug).toBe(slug);
        },
      );
    } finally {
      resetGateway();
      server.stop(true);
    }
  });

  test('returns strict lexical experts on keyless no-embedding brains while still abstaining off-topic', async () => {
    const keyless = new PGLiteEngine();
    await keyless.connect({});
    await keyless.initSchema();
    try {
      await keyless.putPage('people/bob-example', {
        type: 'person',
        title: 'Bob Example',
        compiled_truth: 'Bob Example leads lab automation and robotic liquid handling at Acme Bio.',
        timeline: '2026-01-01: Built lab automation suite.',
      });
      await installFixtureChunks(keyless, 'people/bob-example', [
        {
          chunk_index: 0,
          chunk_text: 'Bob Example leads lab automation and robotic liquid handling at Acme Bio.',
          chunk_source: 'compiled_truth',
          token_count: 13,
        },
      ]);
      await withEnv(
        {
          OPENAI_API_KEY: undefined,
          VOYAGE_API_KEY: undefined,
          GEMINI_API_KEY: undefined,
        },
        async () => {
          resetGateway();
          const experts = await findExperts(keyless, { topic: 'lab automation', limit: 5 });
          expect(experts.map(r => r.slug)).toContain('people/bob-example');
          const offTopic = await findExperts(keyless, { topic: 'medieval pottery restoration', limit: 5 });
          expect(offTopic).toEqual([]);
        },
      );
    } finally {
      resetGateway();
      await keyless.disconnect();
    }
  }, 60_000);

  test('readFixture accepts expect_no_match rows and rejects contradictory labels', () => {
    const validPath = join(dir, 'abstain-valid.jsonl');
    const badPath = join(dir, 'abstain-bad.jsonl');
    writeFileSync(validPath, '{"query":"out of corpus","expected_top_3_slugs":[],"expect_no_match":true}\n');
    writeFileSync(badPath, '{"query":"out of corpus","expected_top_3_slugs":["people/alice-example"],"expect_no_match":true}\n');

    const rows = readFixture(validPath);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.expect_no_match).toBe(true);
    expect(() => readFixture(badPath)).toThrow(/requires an empty/);
  });

  test('eval whoknows grades expect_no_match rows as hits when findExperts abstains', async () => {
    const fixturePath = join(dir, 'eval-abstain.jsonl');
    writeFileSync(
      fixturePath,
      [
        JSON.stringify({ query: 'robotics hardware', expected_top_3_slugs: ['people/alice-example'] }),
        JSON.stringify({ query: 'medieval pottery restoration', expected_top_3_slugs: [], expect_no_match: true }),
      ].join('\n') + '\n',
    );
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    try {
      const code = await runEvalWhoknows(engine, [fixturePath, '--skip-replay', '--json']);
      expect(code).toBe(0);
    } finally {
      console.log = origLog;
    }
    const report = JSON.parse(lines.join('\n')) as { quality: { hits: number; total: number; rows: Array<{ hit: boolean }> } };
    expect(report.quality.total).toBe(2);
    expect(report.quality.hits).toBe(2);
    expect(report.quality.rows.every(r => r.hit)).toBe(true);
  });

  test('doctor discovers operator fixture under ~/.gbrain/eval/whoknows.jsonl (gbrainPath) and validates labels', async () => {
    const fakeHome = join(dir, 'home');
    mkdirSync(join(fakeHome, '.gbrain', 'eval'), { recursive: true });
    const opFixture = join(fakeHome, '.gbrain', 'eval', 'whoknows.jsonl');
    writeFileSync(
      opFixture,
      [
        JSON.stringify({ query: 'q1', expected_top_3_slugs: ['people/a'] }),
        JSON.stringify({ query: 'q2', expected_top_3_slugs: [] }),
        JSON.stringify({ query: 'q3', expected_top_3_slugs: [], expect_no_match: true }),
        JSON.stringify({ query: 'q4', expected_top_3_slugs: ['people/b'] }),
        JSON.stringify({ query: 'q5', expected_top_3_slugs: ['people/c'] }),
        JSON.stringify({ query: 'q6', expected_top_3_slugs: ['people/d'] }),
      ].join('\n') + '\n',
    );
    await withEnv({ GBRAIN_HOME: fakeHome, GBRAIN_WHOKNOWS_FIXTURE_PATH: undefined }, () => {
      expect(resolveWhoknowsFixturePath(process.env, 'not-a-file-url')).toBe(opFixture);
    });
    await withEnv({ GBRAIN_WHOKNOWS_FIXTURE_PATH: opFixture }, async () => {
      const check = await whoknowsHealthCheck({} as never);
      expect(check.status).toBe('ok');
      expect(check.message).toContain('5 queries');
    });
  });
});
