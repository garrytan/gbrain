/**
 * #ISSUE_446: an import or a sync that meets an embedding provider which does not answer stops calling it once one
 * request of the run has run out its deadline, and imports the rest with their chunks queued for `gbrain embed --stale`.
 * Before, every file waited out six attempts of the full deadline (60 s each, plus backoff): 2 of 10 notes imported in
 * 15 minutes.
 *
 * The transport seam plays a provider whose requests all run out their deadline: it throws, at once, the TimeoutError
 * that `AbortSignal.timeout` raises.
 *
 * Serial: configureGateway / resetGateway and the embed transport seam are process-wide.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import * as embedRetry from '../src/core/embed-retry.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';

const timedOut = () => Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' });
let calls = 0;
const withRun = <T>(fn: () => Promise<T>): Promise<T> => {
  const breaker = (embedRetry as { withEmbedRunBreaker?: (run: () => Promise<T>) => Promise<T> }).withEmbedRunBreaker;
  if (!breaker) throw new Error('no run breaker');
  return breaker(fn);
};

beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test-openai-key' } });
  __setEmbedTransportForTests((async () => { calls++; throw timedOut(); }) as never);
});
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });

describe('embedding provider that does not answer', () => {
  test('inside a run, the request that ran out its deadline is the last one sent', async () => {
    calls = 0;
    await withRun(async () => {
      await expect(embedRetry.embedBatchWithBackoff(['first chunk'])).rejects.toThrow(/timed out/);
      await expect(embedRetry.embedBatchWithBackoff(['second chunk'])).rejects.toThrow(/not called again until the run ends/);
    });
    expect(calls).toBe(1);
  }, 20_000);

  test('runImport of 5 notes calls the provider once, imports all 5 and leaves their chunks for embed --stale', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-embed-run-breaker-'));
    const dir = join(home, 'notes');
    mkdirSync(dir);
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `note-${i}.md`), `---\ntype: note\ntitle: Note ${i}\n---\n\nA note whose provider never answers, number ${i}.\n`);
    const engine = new PGLiteEngine();
    await engine.connect({});
    try {
      await engine.initSchema();
      calls = 0;
      const result = await runImport(engine, [dir]);
      expect(calls).toBe(1);
      expect(result.imported).toBe(5);
      const [row] = await engine.executeRaw<{ chunks: number; unembedded: number }>(
        'SELECT count(*)::int AS chunks, count(*) FILTER (WHERE embedding IS NULL)::int AS unembedded FROM content_chunks');
      expect(row.chunks).toBeGreaterThanOrEqual(5);
      expect(row.unembedded).toBe(row.chunks);
    } finally {
      await engine.disconnect();
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
