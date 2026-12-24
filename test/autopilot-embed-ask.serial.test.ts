/**
 * #14386: autopilot embeds its own backlog without a question only up to `sync.cost_gate_min_usd`.
 *
 * 1. Protects: above that amount, or without a price, autopilot sends nothing to the embedding provider. The user hears
 *    of it where his agent looks (doctor with and without the database, `autopilot --status`, a notice in an MCP
 *    session), with the number of files, the estimate and the command that says yes; after the yes the next cycle embeds.
 *    Embedding the user starts himself is not affected.
 * 2. Fails when one of autopilot's ways to embed skips the question, or a wait is only written to a log.
 * 3. ask-above-amount.test.ts pins the amount for the commands a user runs.
 * 4. No new seam: the embedding transport stub counts provider calls.
 *
 * Runs on PGLite here and on Postgres through test/e2e/autopilot-embed-ask-postgres.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { runAutopilotEmbedCommand } from '../src/commands/autopilot-embed.ts';
import { runAutopilotStatus } from '../src/commands/autopilot.ts';
import { runDoctor } from '../src/commands/doctor.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { ASK_ABOVE_KEY } from '../src/core/ask-above.ts';
import { AUTOPILOT_EMBED_WAIT_KEY, approveAutopilotEmbedding, autopilotMayEmbed, hostAutopilotEmbedWait } from '../src/core/autopilot-embed-ask.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { __resetMcpOnboardingForTests } from '../src/core/onboard/mcp-onboarding.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { dispatchToolCall, __resetBackupNoticeForTests } from '../src/mcp/dispatch.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const DIMS = 1536;

for (const backend of testBackends()) describe(`autopilot asks before a large paid embedding (${backend})`, () => {
  let engine: BrainEngine;
  let home: string;
  let embedCalls = 0;

  const inHome = <T>(run: () => Promise<T>) => withEnv({
    GBRAIN_HOME: home, GBRAIN_NON_INTERACTIVE: undefined, GBRAIN_NO_ONBOARD_NUDGE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
  }, run);
  const useModel = (model: string) => configureGateway({ embedding_model: model, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
  const autopilotCycle = () => inHome(() => runCycle(engine, { brainDir: null, phases: ['embed'], mayEmbed: () => autopilotMayEmbed(engine) }));
  const job = (data: Record<string, unknown>) => ({ id: 1, data, signal: new AbortController().signal, updateProgress: async () => {}, isActive: async () => true, log: async () => {} }) as unknown as MinionJobContext;
  async function note(slug: string) {
    await importFromContent(engine, slug, `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\nA synthetic paragraph about a garden.\n`, { noEmbed: true });
  }
  async function printed(run: () => unknown): Promise<string> {
    const { log, error } = console;
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    const exit = process.exit;
    let text = '';
    const take = (chunk: unknown) => { text += `${String(chunk)}\n`; return true; };
    console.log = console.error = (...parts: unknown[]) => { take(parts.join(' ')); };
    process.stdout.write = process.stderr.write = take as typeof process.stdout.write;
    process.exit = (() => { throw Object.assign(new Error('exit'), { exited: true }); }) as typeof process.exit;
    try { await inHome(async () => { await run(); }); } catch (e) { if (!(e as { exited?: boolean }).exited) throw e; } finally {
      Object.assign(console, { log, error });
      process.stdout.write = out;
      process.stderr.write = err;
      process.exit = exit;
    }
    return text;
  }
  const embeddingsCheck = async (db: BrainEngine | null) => {
    const text = await printed(() => runDoctor(db, ['--json', '--only', 'embeddings']));
    const report = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as { checks: Array<{ name: string; status: string; message: string; fix?: { argv: string[]; consent: string[] } }> };
    return report.checks.find(c => c.name === 'embeddings');
  };

  beforeAll(async () => {
    engine = backend === 'postgres' ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect(backend === 'postgres' ? { database_url: requirePostgresTestDatabase() } : {});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => {
    home = emptyHome();
    embedCalls = 0;
    _resetCliExitVerdictForTests();
    __resetMcpOnboardingForTests();
    __resetBackupNoticeForTests();
    useModel('openai:text-embedding-3-small');
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      embedCalls++;
      return { embeddings: values.map(() => Array.from({ length: DIMS }, () => 0.01)), usage: { tokens: 1 } };
    }) as never);
    await engine.unsetConfig(AUTOPILOT_EMBED_WAIT_KEY);
    for (const table of ['minion_jobs', 'content_chunks', 'pages']) await engine.executeRaw(`DELETE FROM ${table}`);
    for (const slug of ['notes/one', 'notes/two', 'notes/three']) await note(slug);
    await engine.setConfig(ASK_ABOVE_KEY, '0');
  });
  afterEach(async () => {
    await engine.unsetConfig(ASK_ABOVE_KEY);
    await engine.unsetConfig(AUTOPILOT_EMBED_WAIT_KEY);
    __setEmbedTransportForTests(null);
    resetGateway();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
  });

  test('above the amount the cycle embeds nothing, and doctor, --status and the next agent session ask', async () => {
    const report = await autopilotCycle();
    expect(report.phases[0]).toMatchObject({ phase: 'embed', status: 'skipped', details: { reason: 'ask_first' } });
    expect(embedCalls).toBe(0);

    const status = JSON.parse(await printed(() => runAutopilotStatus(['--status', '--json'])));
    expect(status.embedding_waits).toMatchObject({ files: 3, ask_above_usd: 0, approved: false });
    expect(await printed(() => runAutopilotStatus(['--status']))).toContain('gbrain autopilot embed --yes');

    for (const db of [engine, null]) {
      const check = await embeddingsCheck(db);
      expect(check, db ? 'with the database' : 'while autopilot holds the brain').toMatchObject({ status: 'warn', fix: { consent: ['paid'] } });
      expect(check!.message).toContain('3 files');
      expect(check!.message).toContain('finds words in these files, but not meaning');
    }
    expect((await embeddingsCheck(null))!.fix!.argv).toEqual(['gbrain', 'autopilot', 'embed', '--yes']);

    const answer = await inHome(() => dispatchToolCall(engine as never, 'search', { query: 'garden' }, { remote: true, transport: 'stdio', sourceId: 'default' }));
    const notices = (answer._meta?.gbrain_notices ?? []) as Array<{ code: string; kind: string; user_message?: string }>;
    expect(notices.find(n => n.code === 'autopilot_embed_wait')).toMatchObject({ kind: 'ask', user_message: expect.stringContaining('3 files') });
    expect(notices.map(n => n.code)).not.toContain('onboard_stale_chunks');
  }, 60_000);

  test('the yes: without the user\'s agreement it is refused; with it the next cycle embeds and the question is gone', async () => {
    expect(await printed(() => runAutopilotEmbedCommand(['--embed']))).toContain('does not wait');
    await autopilotCycle();
    const refused = await printed(() => runAutopilotEmbedCommand(['--embed', '--json']));
    expect(JSON.parse(refused).error ?? JSON.parse(refused).code).toBe('confirmation_required');
    expect(currentExitCode()).toBe(3);
    await autopilotCycle();
    expect(embedCalls).toBe(0);

    _resetCliExitVerdictForTests();
    expect(JSON.parse(await printed(() => runAutopilotEmbedCommand(['--embed', '--yes', '--json'])))).toMatchObject({ action: 'approved', files: 3 });
    expect(JSON.parse(await printed(() => runAutopilotStatus(['--status', '--json']))).embedding_waits.approved).toBe(true);
    expect((await autopilotCycle()).phases[0]!.status).toBe('ok');
    expect(embedCalls).toBeGreaterThan(0);
    await autopilotCycle();
    expect(await engine.getConfig(AUTOPILOT_EMBED_WAIT_KEY)).toBeNull();
    expect(await inHome(async () => hostAutopilotEmbedWait())).toBeNull();

    embedCalls = 0;
    await note('notes/later');
    expect((await autopilotCycle()).phases[0]!.status, 'the yes counted for the files it named').toBe('skipped');
    expect(embedCalls).toBe(0);
  }, 60_000);

  test('a yes does not cover a backlog that costs more than it allowed', async () => {
    await autopilotCycle();
    await inHome(async () => approveAutopilotEmbedding(hostAutopilotEmbedWait()!.est_usd! * 1.5));
    for (const slug of ['notes/four', 'notes/five', 'notes/six']) await note(slug);
    expect((await autopilotCycle()).phases[0]!.status).toBe('skipped');
    expect(embedCalls).toBe(0);
  }, 60_000);

  test('up to the amount autopilot embeds without a question; an unknown price asks', async () => {
    useModel('openai:synthetic-unpriced-model');
    await engine.setConfig(ASK_ABOVE_KEY, '3');
    expect((await autopilotCycle()).phases[0]!.status).toBe('skipped');
    expect(await inHome(async () => hostAutopilotEmbedWait())).toMatchObject({ files: 3, est_usd: null });
    useModel('openai:text-embedding-3-small');
    expect((await autopilotCycle()).phases[0]!.status).toBe('ok');
    expect(embedCalls).toBeGreaterThan(0);
    expect(await engine.getConfig(AUTOPILOT_EMBED_WAIT_KEY)).toBeNull();
  }, 60_000);

  test('autopilot\'s jobs ask; the same jobs and a cycle the user started do not', async () => {
    const backfill = makeEmbedBackfillHandler(engine);
    const embed = makeEmbedHandler(engine);
    expect(await inHome(() => backfill(job({ sourceId: 'default', reason: 'autopilot_freshness' })))).toMatchObject({ status: 'skipped', reason: 'ask_first', embedded: 0 });
    expect(await inHome(() => embed(job({ stale: true, autopilot: true })))).toMatchObject({ embedded: 0, reason: 'ask_first' });
    expect(embedCalls).toBe(0);
    expect(await inHome(() => backfill(job({ sourceId: 'default', reason: 'user' })))).toMatchObject({ status: 'success' });
    expect(embedCalls).toBeGreaterThan(0);
    embedCalls = 0;
    await note('notes/later');
    await inHome(() => runCycle(engine, { brainDir: null, phases: ['embed'] }));
    expect(embedCalls).toBeGreaterThan(0);
  }, 60_000);
});
