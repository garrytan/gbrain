/**
 * #ISSUE_448: an embedding account out of quota answers HTTP 429 with `insufficient_quota` ("You exceeded your current
 * quota, please check your plan and billing details."). No retry can fix it, but embedBatchWithBackoff took it for a
 * rate limit and waited out the whole ladder (six calls, 40-85 s apart) on every batch: `gbrain import` of 5 notes
 * wrote 1 page in 10 minutes. classifyGlobalLlmError already ranks billing above a 429 for the LLM phases; the embed
 * retry loop now asks it too, so the batch fails at once and the import queues the chunks for `gbrain embed --stale`.
 *
 * Serial: configureGateway / resetGateway and the embed transport seam are process-wide.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { embedBatchWithBackoff } from '../src/core/embed-retry.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';

/** The AI SDK's APICallError shape for OpenAI's out-of-quota answer. */
const outOfQuota = () => Object.assign(new Error('You exceeded your current quota, please check your plan and billing details.'), {
  name: 'AI_APICallError',
  statusCode: 429,
  responseBody: JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } }),
});
let calls = 0;

beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-openai-key' } });
  __setEmbedTransportForTests((async () => { calls++; throw outOfQuota(); }) as never);
});
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

describe('embedding account out of quota', () => {
  test('embedBatchWithBackoff fails at the first answer, without the rate-limit ladder', async () => {
    calls = 0;
    const started = Date.now();
    await expect(embedBatchWithBackoff(['a chunk'])).rejects.toThrow(/exceeded your current quota/);
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 10_000);

  test('runImport of 5 notes makes one call per note, imports all 5 and leaves their chunks for embed --stale', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-embed-billing-'));
    const dir = join(home, 'notes');
    mkdirSync(dir);
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `note-${i}.md`), `---\ntype: note\ntitle: Note ${i}\n---\n\nA note embedded on an account out of quota, number ${i}.\n`);
    const engine = new PGLiteEngine();
    await engine.connect({});
    try {
      await engine.initSchema();
      calls = 0;
      const result = await runImport(engine, [dir]);
      expect(result.imported).toBe(5);
      expect(calls).toBe(5);
      const [row] = await engine.executeRaw<{ chunks: number; unembedded: number }>(
        'SELECT count(*)::int AS chunks, count(*) FILTER (WHERE embedding IS NULL)::int AS unembedded FROM content_chunks');
      expect(row.unembedded).toBe(row.chunks);
    } finally {
      await engine.disconnect();
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
