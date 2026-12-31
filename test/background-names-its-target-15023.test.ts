/**
 * #15023: `gbrain embed <slug> --background` printed a job id, but the job did not carry the slug, so it failed with
 * "No embed target specified" and the page was never embedded. `extract-conversation-facts --background` without
 * --source-id queued a job its handler refuses for the missing source. Here the queued jobs really run in a worker.
 * On PGLite `--background` runs inline, so only the embed itself is checked there.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runEmbed } from '../src/commands/embed.ts';
import { runExtractConversationFacts } from '../src/commands/extract-conversation-facts.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { __setEmbedTransportForTests, configureGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) describe(`--background keeps the target of its command [${backend}]`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-background' } });
    __setEmbedTransportForTests((async (opts: { values: string[] }) => ({ embeddings: opts.values.map(() => [1, ...new Array(1535).fill(0)]) })) as never);
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    for (const slug of ['notes/first', 'notes/second', 'notes/third']) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `The page ${slug} is about widget-co.` });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: `The page ${slug} is about widget-co.`, chunk_source: 'compiled_truth', token_count: 9 }]);
    }
  }, 120_000);
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    await close?.();
  });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

  const quiet = async (run: () => Promise<unknown>) => {
    const spies = [spyOn(process.stdout, 'write').mockImplementation((() => true) as never), spyOn(process.stderr, 'write').mockImplementation((() => true) as never),
      spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
    try { return await run(); } finally { spies.forEach(spy => spy.mockRestore()); }
  };
  const embedded = async () => (await engine.executeRaw<{ slug: string }>(
    'SELECT DISTINCT p.slug FROM pages p JOIN content_chunks c ON c.page_id = p.id WHERE c.embedding IS NOT NULL ORDER BY 1')).map(row => row.slug);
  const jobs = () => engine.executeRaw<{ status: string; error_text: string | null; source: string | null; slug: string | null }>(
    "SELECT status, error_text, data->>'sourceId' AS source, data->>'slug' AS slug FROM minion_jobs ORDER BY id");
  const work = () => withEnv({ OPENAI_API_KEY: 'sk-test-background' }, async () => {
    const worker = new MinionWorker(engine, { queue: 'default', concurrency: 1, pollInterval: 25, healthCheckInterval: 0, maxRssMb: 0 });
    await registerBuiltinHandlers(worker, engine);
    const run = worker.start();
    try {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && (await jobs()).some(job => ['waiting', 'active'].includes(job.status))) await new Promise(resolve => setTimeout(resolve, 25));
    } finally { worker.stop(); await run; }
  });

  test('embed <slug> --background embeds that page and no other', async () => {
    await quiet(async () => { await runEmbed(engine, ['notes/first', '--background']); if (backend === 'postgres') await work(); });
    if (backend === 'postgres') expect(await jobs()).toEqual([{ status: 'completed', error_text: null, source: null, slug: 'notes/first' }]);
    expect(await embedded()).toEqual(['notes/first']);
  }, 90_000);

  test.skipIf(backend !== 'postgres')('two pages get two jobs, and both are embedded', async () => {
    await quiet(async () => {
      for (const slug of ['notes/second', 'notes/third', 'notes/third']) await runEmbed(engine, [slug, '--background']);
      await work();
    });
    expect((await jobs()).map(job => [job.slug, job.status])).toEqual([['notes/second', 'completed'], ['notes/third', 'completed']]);
    expect(await embedded()).toEqual(expect.arrayContaining(['notes/second', 'notes/third']));
  }, 90_000);

  test('embed --background without pages is refused before anything is queued', async () => {
    const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    try { await expect(quiet(() => runEmbed(engine, ['--background']))).rejects.toThrow('exit 1'); } finally { exit.mockRestore(); }
    expect(await jobs()).toEqual([]);
  });

  test('a source or page whose name got lost is refused, not taken for all of them', async () => {
    for (const args of [['--source-id', '--background'], ['--background', '--source-id'], ['--slug', '--background'], ['--background', '--slugs']]) {
      await expect(quiet(() => runExtractConversationFacts(engine, ['--dry-run', ...args]))).rejects.toThrow('needs a value');
    }
    expect(await jobs()).toEqual([]);
  });

  test.skipIf(backend !== 'pglite')('extract-conversation-facts --background runs inline', async () => {
    await quiet(() => runExtractConversationFacts(engine, ['--background', '--dry-run']));
    expect(await jobs()).toEqual([]);
  });

  test.skipIf(backend !== 'postgres')('extract-conversation-facts --background queues a job for each source, and each one runs', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('widget-notes', 'widget-notes') ON CONFLICT DO NOTHING");
    await quiet(async () => { await runExtractConversationFacts(engine, ['--background', '--dry-run']); await work(); });
    expect((await jobs()).map(job => [job.source, job.status, job.error_text]).sort()).toEqual([['default', 'completed', null], ['widget-notes', 'completed', null]]);
    await engine.executeRaw('DELETE FROM minion_jobs');
    await quiet(() => runExtractConversationFacts(engine, ['--background', '--dry-run', '--source-id', 'widget-notes']));
    expect((await jobs()).map(job => job.source)).toEqual(['widget-notes']);
  }, 90_000);
});
