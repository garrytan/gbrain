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

describe('#9543 / #9006: whoknows abstains without supporting retrieval evidence', () => {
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
  }, 120_000);

  afterAll(async () => {
    resetGateway();
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('abstains on uncorroborated relaxed lexical hit while keeping evidence-backed matches', async () => {
    // 1. Evidence-backed lexical match returns Alice Example
    const supported = await findExperts(engine, { topic: 'robotics hardware', limit: 5 });
    expect(supported.map(r => r.slug)).toContain('people/alice-example');

    // 2. Uncorroborated OR-relaxed lexical hit (only 'hardware' matches, two other terms absent) abstains
    const weakRelaxed = await findExperts(engine, { topic: 'medieval pottery hardware', limit: 5 });
    expect(weakRelaxed).toEqual([]);
  });

  test('abstains on weak vector-only nearest-neighbor hit', async () => {
    // 3. Weak vector-only nearest-neighbor hit (cosine ~0.30, zero lexical match) via local mock embedding server abstains
    const queryVec = Array.from(unitVec([[0, 1.0]], schemaDim));
    let embedHits = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        embedHits++;
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: queryVec }],
            model: 'text-embedding-3-small',
            usage: { prompt_tokens: 3, total_tokens: 3 },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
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
          const raw = await hybridSearch(engine, 'medieval pottery restoration', { types: ['person', 'company'], limit: 50, salience: 'off', recency: 'off' });
          expect(raw.map(r => r.slug)).toContain('people/alice-example');
          const weakVec = await findExperts(engine, { topic: 'medieval pottery restoration', limit: 5 });
          expect(embedHits).toBeGreaterThan(0);
          expect(weakVec).toEqual([]);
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
        JSON.stringify({ query: 'medieval pottery hardware', expected_top_3_slugs: [], expect_no_match: true }),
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
