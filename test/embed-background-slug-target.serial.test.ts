/**
 * `gbrain embed <slug> --background` must carry the positional slug into the
 * queued job, like the other modes do.
 *
 * The `--background` payload builder (src/commands/embed.ts) read only
 * `--slugs`, `--all` and `--stale`, never the positional slug. So
 * `embed <slug> --background` on a brain with a worker (a non-PGLite,
 * minion-capable brain) submitted a job with no target: runEmbedCore threw
 * "No embed target specified", the worker retried once and dead-lettered the
 * job, while the operator had already been handed a job_id and believed the
 * page was being embedded. On PGLite `--background` degrades to an inline run
 * that reads the positional slug from the args, so the loss was invisible
 * there; the queued path is where it bit.
 *
 * Discriminator: a source pin on the payload builder (the queued payload is
 * not observable on PGLite, which runs inline, so this mirrors the sibling
 * jobs-embed-background-parity pins). The handler assertions below document
 * the impact: the handler embeds when a slug is present and throws, leaving
 * the page unembedded, when the payload has no target.
 */
import { describe, it, expect, beforeAll, afterAll, mock } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let embedCalls = 0;
mock.module('../src/core/embedding.ts', () => ({
  embedBatch: async (texts: string[]) => {
    embedCalls++;
    return texts.map(() => new Float32Array(1536));
  },
  currentEmbeddingSignature: () => 'test:model:1536',
  embedQuery: async () => new Float32Array(1536),
}));
import { MinionWorker } from '../src/core/minions/worker.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
const savedKey = process.env.OPENAI_API_KEY;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = 'sk-bg-slug-test-fake';
  resetGateway();
  configureGateway({
    embedding_model: 'openai:text-embedding-3-small',
    embedding_dimensions: 1536,
    env: { OPENAI_API_KEY: 'sk-bg-slug-test-fake' },
  });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
  if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = savedKey;
});

async function embedHandler() {
  const worker = new MinionWorker(engine, { concurrency: 1 });
  await registerBuiltinHandlers(worker, engine);
  const handler = (worker as unknown as { handlers: Map<string, (j: unknown) => Promise<unknown>> }).handlers.get('embed');
  if (!handler) throw new Error('embed handler not registered');
  return handler;
}

function fakeJob(data: Record<string, unknown>) {
  return { id: 'job-bg-slug-test', data, signal: new AbortController().signal, updateProgress: async () => {} };
}

describe('embed <slug> --background carries the positional slug', () => {
  it('the --background payload builder serializes the positional slug', () => {
    // test-reads-source-ok[structural]: the queued payload is not observable on PGLite (it runs inline), so this pins the builder wiring the way the jobs-embed-background-parity sibling does.
    const embedSrc = readFileSync(join(import.meta.dir, '..', 'src', 'commands', 'embed.ts'), 'utf-8');
    // The positional slug must be resolved and put on the payload. Fails on
    // master, where the builder reads only --slugs/--all/--stale.
    expect(embedSrc).toContain('const backgroundSlug =');
    expect(embedSrc).toMatch(/paramBuilder[\s\S]{0,1800}slug: backgroundSlug/);
  });

  it('the handler embeds when a slug is present, and an empty payload is a dead job (the bug impact)', async () => {
    await engine.putPage('notes/bg-slug-page', { type: 'note', title: 'bg slug', compiled_truth: '# p\n\nsome body text to embed' });
    const handler = await embedHandler();

    // A payload carrying the slug embeds the page: the handler already reads it.
    embedCalls = 0;
    await handler(fakeJob({ slug: 'notes/bg-slug-page' }));
    expect(embedCalls).toBeGreaterThan(0);

    // The payload the master builder produced for `embed <slug> --background`
    // has no target: the handler throws and nothing is embedded, which is the
    // job the worker dead-letters after telling the operator a job_id.
    embedCalls = 0;
    await expect(handler(fakeJob({ all: false, stale: false, dryRun: false, noImages: false }))).rejects.toThrow('No embed target specified');
    expect(embedCalls).toBe(0);
  }, 30000);
});
