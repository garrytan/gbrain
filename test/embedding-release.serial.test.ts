/**
 * Every saved passage gets its vector through ordinary stale runs, without a command (src/core/embedding-release.ts).
 *
 * Protects: a page an older gbrain marked `embed_skip: oversized` that fits today's limit, and a page held for approval
 * by the oversized-page upgrade or the conversation archive, are embedded by `runEmbedCore({ stale: true })` and by the
 * embed-backfill job. What the owner set stays: his own mark, his limits, his amount before a question, a spend cap.
 * Fails when: such a page keeps NULL vectors after a stale run while nothing says so (before this change it did, for
 * months), when a hold opens past the amount, or when a priced or dry run changes more than it said.
 *
 * Serial: installs the process-global embedding transport seam.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { reconcileDueFactsPages } from '../src/core/facts/durable-coverage.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import { GLOBAL_MAINTENANCE_PROGRESS_KEY, makeAutopilotGlobalMaintenanceHandler } from '../src/core/minions/handlers/autopilot-global-maintenance.ts';
import { makeEmbedCatchUpHandler } from '../src/core/minions/handlers/embed-catch-up.ts';
import { runIdleUpkeep } from '../src/core/maintenance/idle.ts';
import { MAINTENANCE_LAST_RUN_KEY } from '../src/core/maintenance/run.ts';
import type { CycleReport } from '../src/core/cycle.ts';
import { holdPageEmbedding, holdPaidCallsOffPage, planPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { embedStaleForSource } from '../src/core/embed-stale.ts';
import { runEmbedCore } from '../src/commands/embed.ts';
import { keptEmbedVectors, runAdmittedEmbedBatches, withAdmittedEmbedBatch } from '../src/core/ai/embed-batch-plan.ts';
import { BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { planEmbedBackfill } from '../src/core/embed-consent.ts';
import { RUN_TIME_ABORT_REASON } from '../src/core/embed-cost-cap.ts';
import { currentEmbeddingSignature } from '../src/core/embedding.ts';
import { heldEmbedArgv } from '../src/core/held-embedding.ts';
import { withWriteAttribution } from '../src/core/persistence/context.ts';
import { acquireWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { SYNC_IMPORT_PROVENANCE_OP } from '../src/core/persistence/sync-holds.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { RELEASED_USD_KEY, RELEASE_ASK_KEY, RELEASE_PORTION_CHUNKS, releaseWaitingEmbeddings, takeReleaseAskNotice } from '../src/core/embedding-release.ts';
import { readContentChunksEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { runOversizedBackfill } from '../src/core/oversized-backfill.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { AIConfigError } from '../src/core/ai/errors.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { conversationPage } from './helpers/conversation-page.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { withManagedFixtureWrite } from './helpers/managed-e2e-fixture-write.ts';
import { requestFixture } from './helpers/persistence-request-fixture.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const MODEL = 'openai:text-embedding-3-large';
const MARK = { embed_skip: { reason: 'oversized', bytes: 1_500_000 }, content_flag: { reason: 'oversized' } };
const home = mkdtempSync(join(tmpdir(), 'embedding-release-'));
const env = { GBRAIN_HOME: home, HOME: home, GBRAIN_AUDIT_DIR: home };
const engines: Array<{ name: string; engine: BrainEngine; reset(): Promise<void> }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let sent: string[] = [];

async function configure(engine: BrainEngine): Promise<void> {
  const dims = (await readContentChunksEmbeddingDim(engine)).dims!;
  configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake' } });
  __setEmbedTransportForTests((async (input: { values: string[] }) => {
    sent.push(...input.values);
    return { embeddings: input.values.map(() => new Array(dims).fill(0.001)), usage: { tokens: input.values.length * 4 } };
  }) as never);
}

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push({ name: 'pglite', engine: lite, reset: () => resetPgliteState(lite) });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    closePostgres = pg.close;
    engines.push({ name: 'postgres', engine: pg.engine, reset: async () => {
      await pg.engine.executeRaw('DELETE FROM pages');
      await pg.engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
      for (const key of ['spend.posture', 'sync.cost_gate_min_usd', 'pricing.overrides', 'content_sanity.bytes_block', 'pages.segmented_storage', RELEASED_USD_KEY, RELEASE_ASK_KEY]) await pg.engine.unsetConfig(key);
    } });
  }
}, 180_000);

afterAll(async () => {
  __setEmbedTransportForTests(null);
  resetGateway();
  for (const { engine } of engines) await engine.disconnect().catch(() => {});
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => { sent = []; });

/** One case on each engine, from an empty brain. */
function onEach(title: string, run: (engine: BrainEngine) => Promise<void>, timeout = 180_000): void {
  test(title, () => withEnv(env, async () => {
    for (const { engine, reset } of engines) {
      await reset();
      await configure(engine);
      sent = [];
      await run(engine);
    }
  }), timeout);
}

/** A page with `chunks` passages and no vector, as sync leaves it. */
async function seed(engine: BrainEngine, slug: string, chunks: number, opts: { large?: boolean; frontmatter?: Record<string, unknown>; hold?: string; sourceId?: string } = {}): Promise<number> {
  const sourceId = opts.sourceId ?? 'default';
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: opts.large ? 'alice-example met acme-example. '.repeat(Math.ceil((PAGE_INLINE_MAX_BYTES + 4096) / 32)) : `Notes of ${slug}.`,
    ...(opts.frontmatter && { frontmatter: opts.frontmatter }) }, { sourceId });
  await installFixtureChunks(engine, slug, Array.from({ length: chunks }, (_, i) => ({ chunk_index: i, chunk_text: `${slug} passage ${i}`, chunk_source: 'compiled_truth' as const, token_count: 4 })), { sourceId });
  const id = await pageId(engine, slug);
  if (opts.hold) await holdPageEmbedding(engine, id, opts.hold);
  return id;
}

async function pageId(engine: BrainEngine, slug: string): Promise<number> {
  return Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
}

/** Pages that still have a passage without a vector. */
async function waiting(engine: BrainEngine): Promise<string[]> {
  return (await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p WHERE EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id AND cc.embedding IS NULL)
    OR NOT EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id) ORDER BY p.slug`)).map(row => row.slug);
}

const stale = (engine: BrainEngine, opts: Record<string, unknown> = {}) => runEmbedCore(engine, { stale: true, quiet: true, ...opts });

/** Makes one passage of these fixtures cost cents, so a few pages pass the amount GBrain spends without asking. */
const costly = (engine: BrainEngine) => engine.setConfig('pricing.overrides', JSON.stringify({ [MODEL]: 100_000 }));

describe('an ordinary stale run embeds what an older gbrain left waiting', () => {
  onEach('old size marks and approval holds go, for an inline, a segmented and a chunkless page', async engine => {
    await seed(engine, 'notes/plain', 2);
    await seed(engine, 'chats/marked', 3, { large: true, frontmatter: MARK });
    await seed(engine, 'chats/marked-and-held', 3, { large: true, frontmatter: MARK, hold: 'upgrade_backfill' });
    await seed(engine, 'chats/held', 3, { large: true, hold: 'upgrade_backfill' });
    await seed(engine, 'conversations/old', 2, { hold: 'archive_backfill', frontmatter: { transcript_archive: { embedding_hold: 'archive_backfill' } } });
    const chunkless = await seed(engine, 'chats/chunkless', 1, { frontmatter: MARK });
    await engine.executeRaw('DELETE FROM content_chunks WHERE page_id = $1', [chunkless]);
    await engine.setConfig('pages.segmented_storage', 'on');
    await engine.setConfig('content_sanity.bytes_block', '500000');
    expect((await importFromContent(engine, 'chats/segmented', conversationPage(1_200_000, { seed: 7, needles: [] }), { noEmbed: true })).status).toBe('imported');
    await engine.unsetConfig('content_sanity.bytes_block');
    const before = await engine.executeRaw('SELECT slug, content_hash, updated_at, body_storage FROM pages ORDER BY slug');

    expect((await stale(engine)).failures).toBe(0);
    expect((await stale(engine)).failures).toBe(0);

    expect(await waiting(engine)).toEqual([]);
    expect(await engine.executeRaw('SELECT slug, content_hash, updated_at, body_storage FROM pages ORDER BY slug')).toEqual(before);
    expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip' OR frontmatter ? 'content_flag'")).toEqual([]);
    expect(await engine.executeRaw("SELECT page_id FROM page_embedding_budget WHERE state <> 'open'")).toEqual([]);
    const calls = sent.length;
    await stale(engine);
    expect(sent.length).toBe(calls);
  });

  onEach('the embed-backfill job does the same for its source, and only for it', async engine => {
    await seed(engine, 'chats/here', 2, { hold: 'archive_backfill' });
    await seed(engine, 'chats/there', 2, { hold: 'archive_backfill', sourceId: 'other' });
    const result = await embedStaleForSource(engine, 'default', { releaseWaiting: true });
    expect(result).toMatchObject({ embedded: 2, done: true });
    expect(await waiting(engine)).toEqual(['chats/there']);
  });

  onEach('a day of a conversation opens two days after it was last written, whatever the amount', async engine => {
    await engine.setConfig('sync.cost_gate_min_usd', '0');
    const quiet = await seed(engine, 'conversations/quiet', 1, { hold: 'archive_open_day' });
    await seed(engine, 'conversations/today', 1, { hold: 'archive_open_day' });
    await engine.executeRaw("UPDATE page_embedding_budget SET updated_at = now() - interval '3 days' WHERE page_id = $1", [quiet]);
    await stale(engine);
    expect(await waiting(engine)).toEqual(['conversations/quiet', 'conversations/today']);
    await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '3 days' WHERE id = $1", [quiet]);
    await stale(engine);
    expect(await waiting(engine)).toEqual(['conversations/today']);
  });

  onEach('portions: the shortest pages first, and no second portion while the first still waits', async engine => {
    await seed(engine, 'chats/a-long', RELEASE_PORTION_CHUNKS + 1, { hold: 'archive_backfill' });
    await seed(engine, 'chats/b-short', 2, { hold: 'archive_backfill' });
    await seed(engine, 'chats/c-short', 1, { hold: 'archive_backfill' });
    const open = async () => (await engine.executeRaw<{ slug: string }>("SELECT p.slug FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE b.state = 'open' ORDER BY 1")).map(row => row.slug);
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 2, passages: 3 });
    expect(await open()).toEqual(['chats/b-short', 'chats/c-short']);
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 0 });
    await engine.executeRaw("UPDATE content_chunks SET embedding = (SELECT array_fill(0.1::real, ARRAY[vector_dims(d.v)])::vector FROM (SELECT array_fill(0.1::real, ARRAY[$1::int])::vector AS v) d) WHERE page_id IN (SELECT page_id FROM page_embedding_budget WHERE state = 'open')", [(await readContentChunksEmbeddingDim(engine)).dims]);
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 1, passages: RELEASE_PORTION_CHUNKS + 1 });
  });

  onEach('a page that loses its mark keeps its revision, that revision\'s writer and everything else about it', async engine => {
    for (const slug of ['notes/sealed', 'notes/unattributed', 'notes/chunkless']) await seed(engine, slug, slug === 'notes/chunkless' ? 0 : 2, { frontmatter: MARK });
    await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug <> 'notes/chunkless'");
    await engine.transaction(tx => withWriteAttribution(tx, TEST_WRITE_ATTRIBUTION, () => tx.executeRaw("UPDATE pages SET title = 'Written by someone' WHERE slug = 'notes/sealed'")));
    await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/sealed'");
    const rows = async () => (await engine.executeRaw<{ row: Record<string, unknown> }>("SELECT to_jsonb(p) - 'search_vector' AS row FROM pages p ORDER BY slug")).map(({ row: { frontmatter, generation, ...rest } }) => ({ ...rest, marked: 'embed_skip' in (frontmatter as object) }));
    const before = await rows();
    expect(before.find(row => (row as Record<string, unknown>).slug === 'notes/sealed')).toMatchObject({ revision_principal_id: TEST_WRITE_ATTRIBUTION.principal.id, marked: true });
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ marks: 3 });
    // A page without passages is unsealed, so the next run cuts it into passages.
    expect(await rows()).toEqual(before.map(row => ({ ...row, marked: false, ...((row as Record<string, unknown>).slug === 'notes/chunkless' && { text_projection_revision: null }) })));
  });

  onEach('a page nobody could embed for a day no longer blocks the next portion', async engine => {
    await seed(engine, 'chats/refused', RELEASE_PORTION_CHUNKS, { hold: 'archive_backfill' });
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 1 });
    await seed(engine, 'chats/next', 1, { hold: 'archive_backfill' });
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 0 });
    await engine.executeRaw("UPDATE page_embedding_budget SET updated_at = now() - interval '25 hours' WHERE state = 'open'");
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 1, passages: 1 });
  });

  onEach('a marked page opens also behind thousands of pages that wait for a yes', async engine => {
    await costly(engine);
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth) SELECT 'default', 'days/' || n, 'note', 'Day', 'A day.' FROM generate_series(1, 2001) n");
    await engine.executeRaw("INSERT INTO page_embedding_budget (page_id, state, reason) SELECT id, 'held', 'archive_backfill' FROM pages");
    await seed(engine, 'notes/marked', 3, { frontmatter: MARK });
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 1, passages: 3, marks: 1, ask: { pages: 2001 } });
  });
});

describe('a page longer than one run', () => {
  onEach('keeps the vectors of a run that used up its time, so it is finished and paid for once', async engine => {
    const passages = 900;
    await seed(engine, 'chats/long', passages, { frontmatter: MARK });
    await seed(engine, 'notes/behind', 1);
    const dims = (await readContentChunksEmbeddingDim(engine)).dims!;
    let answered = 0, tonight = 0;
    // The provider answers three requests a night; the next one is still open when the run's time is up.
    __setEmbedTransportForTests((async ({ values, abortSignal }: { values: string[]; abortSignal?: AbortSignal }) => {
      if (++tonight > 3) await new Promise<void>((_, reject) => {
        if (abortSignal!.aborted) reject(abortSignal!.reason);
        abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason), { once: true });
      });
      answered += values.length;
      return { embeddings: values.map(() => new Array(dims).fill(0.001)), usage: { tokens: values.length * 4 } };
    }) as never);
    await releaseWaitingEmbeddings(engine);
    await withEnv({ GBRAIN_EMBED_TIME_BUDGET_MS: '2000', GBRAIN_EMBED_CONCURRENCY: '1' }, async () => {
      for (let night = 0; night < 10 && (await waiting(engine)).length; night++) {
        tonight = 0;
        expect((await stale(engine)).failures).toBe(0);
      }
    });
    expect(await waiting(engine)).toEqual([]);
    expect(answered).toBe(passages + 1);
  });

  onEach('keeps them too in the upkeep of a quiet server, in autopilot and in every embed job, whose time ends inside the page', async engine => {
    await seed(engine, 'chats/long', 2_000, { frontmatter: MARK });
    await releaseWaitingEmbeddings(engine);
    await engine.setConfig('version', String(LATEST_VERSION));
    const dims = (await readContentChunksEmbeddingDim(engine)).dims!;
    const vectors = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NOT NULL'))[0]!.n);
    /** The provider answers `requests` requests; the next one is open when the run stops, and `whenOpen` runs then. */
    const kept = async (run: () => Promise<unknown>, requests = 2, whenOpen?: () => void) => {
      const before = await vectors();
      let answered = 0;
      __setEmbedTransportForTests((async ({ values, abortSignal }: { values: string[]; abortSignal?: AbortSignal }) => {
        if (--requests < 0) await new Promise<void>((_, reject) => {
          if (abortSignal!.aborted) return reject(abortSignal!.reason);
          abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason), { once: true });
          if (requests === -1) setTimeout(() => whenOpen?.(), 50);
        });
        answered += values.length;
        return { embeddings: values.map(() => new Array(dims).fill(0.001)), usage: { tokens: values.length * 4 } };
      }) as never);
      await run();
      expect(answered).toBeGreaterThan(0);
      expect(await vectors() - before).toBe(answered);
    };
    const upkeep = (signal: AbortSignal, budgetMs: number) => runIdleUpkeep(engine, { runner: 'serve', signal, budgetMs, providers: { embedding: true, decideConflict: false, fenceRepairModel: false, contentRepairModel: false },
      cycle: async () => ({ status: 'ok', phases: [] }) as unknown as CycleReport });
    const job = (name: string, data: Record<string, unknown>, ms: number) => {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
      return { context: { id: 1, name, data, attempts_made: 0, idempotency_key: null, signal: controller.signal, deadlineAtMs: Date.now() + ms, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as never, done: () => clearTimeout(timer) };
    };
    try {
      await withEnv({ GBRAIN_EMBED_CONCURRENCY: '1' }, async () => {
        await kept(() => upkeep(new AbortController().signal, 3_000));
        await engine.unsetConfig(MAINTENANCE_LAST_RUN_KEY);
        const request = new AbortController();
        await kept(() => upkeep(request.signal, 60_000), 1, () => request.abort());
        const night = job('autopilot-global-maintenance', { phases: ['embed'] }, 6_000);
        await kept(() => makeAutopilotGlobalMaintenanceHandler(engine)(night.context));
        night.done();
        const catchUp = job('embed-catch-up', {}, 6_000);
        const outOfTime = (run: Promise<unknown>) => run.then(() => 'completed', (error: Error) => error.message);
        const TIME_LIMIT = /time limit \(aborted: timeout\): [1-9]\d* passage\(s\) were embedded and saved/;
        await kept(async () => expect(await outOfTime(makeEmbedCatchUpHandler(engine)(catchUp.context))).toMatch(TIME_LIMIT));
        catchUp.done();
        const background = job('embed', { stale: true, catchUp: true }, 6_000);
        await kept(async () => expect(await outOfTime(makeEmbedHandler(engine)(background.context))).toMatch(TIME_LIMIT));
        background.done();
        await engine.executeRaw('DELETE FROM pages');
        await seed(engine, 'chats/short', 200);
        // This one must have saved by its deadline, a tenth of the time after it stops: 3 s here, which a busy machine needs.
        const backfill = job('embed-backfill', { sourceId: 'default' }, 30_000);
        await kept(async () => expect(await outOfTime(makeEmbedBackfillHandler(engine)(backfill.context))).toMatch(TIME_LIMIT), 1);
        backfill.done();
      });
    } finally {
      for (const key of [MAINTENANCE_LAST_RUN_KEY, 'maintenance.embed_spend', 'autopilot.last_global_at', GLOBAL_MAINTENANCE_PROGRESS_KEY]) await engine.unsetConfig(key);
    }
  });

  test('keeps them too when the time ends while the next request waits for its turn under a cost cap', async () => {
    const tracker = new BudgetTracker({ maxCostUsd: 0.001, label: 'embed' });
    const hold = { modelId: MODEL, estimatedInputTokens: 5_000, maxOutputTokens: 0, kind: 'embed' as const, label: 'gateway.embed' };
    const controller = new AbortController(), vector = new Float32Array([1, 0]);
    let admitted = 0;
    const run = runAdmittedEmbedBatches([['first'], ['second']], 2, [0, 1], MODEL, batch => withAdmittedEmbedBatch(tracker, batch, hold, controller.signal, async () => [], async () => {
      admitted++;
      setTimeout(() => controller.abort(RUN_TIME_ABORT_REASON), 20);
      return [vector];
    }));
    const stopped = await run.then(() => null, (error: unknown) => error);
    expect(admitted).toBe(1);
    expect(keptEmbedVectors(stopped, 2)).toEqual([vector, null]);
  });
});

describe('what the owner set stays', () => {
  onEach('a question about older conversations stands after their old size mark went', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/day-${i}`, 10, { frontmatter: { ...MARK, transcript_archive: { embedding_hold: 'archive_backfill' } } });
    await seed(engine, 'meetings/call', 10, { frontmatter: { ...MARK, call_import: { embedding_hold: 'call_import' } } });
    expect(await releaseWaitingEmbeddings(engine)).toMatchObject({ pages: 0, marks: 5, ask: { pages: 4, passages: 40 } });
    expect((await takeReleaseAskNotice(engine, 'agent-day', Date.now() + 9 * 86_400_000))!.why).toContain('4 saved page(s) with 40 passages');
    expect((await planEmbedBackfill(engine, {})).est_usd).toBe(0);
    const listed = await heldEmbedArgv(engine, ['--held', '--dry-run'], null, () => {});
    expect(listed).toMatchObject({ held: 5 });
  });

  onEach('another model than the page opened for is asked about, also after a first request', async engine => {
    await costly(engine);
    const id = await seed(engine, 'chats/long', 20, { large: true, frontmatter: MARK });
    await releaseWaitingEmbeddings(engine);
    const ask = async () => (await planEmbedBackfill(engine, {})).ask_usd;
    expect(await ask()).toBe(0);
    await engine.executeRaw("UPDATE page_embedding_budget SET embedding_signature = 'openai:cheaper-model:1024' WHERE page_id = $1", [id]);
    const usd = await ask();
    expect(usd).toBeGreaterThan(0);
    expect((await engine.reservePageEmbedding(id, { approved: false, approvedCapUsd: null, configuredCapUsd: Infinity, signature: currentEmbeddingSignature(), chunks: [{ chunkIndex: 0, costUsd: 0 }], junk: { reason: null } })).kind).toBe('grant');
    expect(await ask()).toBe(usd);
  });

  onEach('the preview names pages that wait only behind an old size mark', async engine => {
    await costly(engine);
    await seed(engine, 'chats/long', 20, { frontmatter: MARK });
    const said: string[] = [];
    expect(await heldEmbedArgv(engine, ['--held', '--dry-run'], null, line => said.push(line))).toMatchObject({ held: 0, old_size_marks: { pages: 1, passages: 20 } });
    expect(said.join('\n')).toContain('1 page(s) with 20 passage(s) wait only behind an old size mark');
    expect(said.join('\n')).toContain('take the mark off and embed them.');
    said.length = 0;
    await engine.setConfig('sync.cost_gate_min_usd', '0');
    await heldEmbedArgv(engine, ['--held', '--dry-run'], null, line => said.push(line));
    expect(said.join('\n')).toContain('no more than your $0.00 (sync.cost_gate_min_usd), and otherwise hold them for your approval');
  });

  for (const how of ['the stale run', 'reindex --oversized'] as const) {
    onEach(`an imported call that was held keeps waiting for his yes after ${how} took its old size mark off`, async engine => {
      const call = { ...MARK, call_import: { embedding_hold: 'call_import' } };
      await seed(engine, 'meetings/call', 3, { frontmatter: call });
      await seed(engine, 'meetings/long-call', 3, { large: true, frontmatter: call });
      for (const amount of [null, '10']) {
        if (amount) await engine.setConfig('sync.cost_gate_min_usd', amount);
        await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb', [JSON.stringify(MARK)]);
        await engine.executeRaw('DELETE FROM page_embedding_budget');
        if (how === 'reindex --oversized') expect(await runOversizedBackfill(engine)).toMatchObject({ reindexed: 2, held_for_approval: 2 });
        await stale(engine);
        await stale(engine);
        expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip'")).toEqual([]);
        expect(await engine.executeRaw("SELECT page_id FROM page_embedding_budget WHERE state <> 'held' OR reason <> 'call_import'")).toEqual([]);
        expect(await waiting(engine)).toEqual(['meetings/call', 'meetings/long-call']);
        expect(sent.filter(text => text.includes('passage'))).toEqual([]);
      }
    });
  }

  onEach('a yes for one source does not open the others because the rest is cheap', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/work-${i}`, 10, { hold: 'archive_backfill', sourceId: 'work' });
    await seed(engine, 'chats/private', 3, { hold: 'archive_backfill', sourceId: 'home' });
    await stale(engine);
    expect(await engine.getConfig(RELEASE_ASK_KEY)).not.toBeNull();
    await engine.executeRaw("UPDATE page_embedding_budget b SET state = 'open', reason = NULL FROM pages p WHERE p.id = b.page_id AND p.source_id = 'work'");
    await stale(engine);
    await stale(engine);
    expect(await waiting(engine)).toEqual(['chats/private']);
    const notice = await takeReleaseAskNotice(engine, 'agent-rest', Date.now() + 5 * 86_400_000);
    expect(notice!.why).toContain('1 saved page(s) with 3 passages');
    await engine.setConfig('sync.cost_gate_min_usd', '100000');
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
    expect(await engine.getConfig(RELEASE_ASK_KEY)).toBeNull();
  });

  for (const between of ['runs', 'an agent asks']) onEach(`a page he left waiting stays unsent after a save with paid calls off and one by someone else, when ${between} in between`, async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/work-${i}`, 10, { hold: 'archive_backfill', sourceId: 'work' });
    const id = await seed(engine, 'chats/private', 3, { hold: 'archive_backfill', sourceId: 'home' });
    await stale(engine);
    await engine.executeRaw("UPDATE page_embedding_budget b SET state = 'open', reason = NULL FROM pages p WHERE p.id = b.page_id AND p.source_id = 'work'");
    await stale(engine);
    const before = sent.length;
    await holdPaidCallsOffPage(engine, [id]);
    if (between === 'runs') { await stale(engine); await stale(engine); }
    else expect((await takeReleaseAskNotice(engine, 'agent-parked', Date.now() + 6 * 86_400_000))!.why).toContain('1 saved page(s) with 3 passages');
    expect(await engine.getConfig(RELEASE_ASK_KEY)).not.toBeNull();
    expect((await planPageEmbedding(engine, { id, compiled_truth: 'Notes.', timeline: '' } as never, [{ chunk_index: 0, chunk_text: 'Notes.' }], { liftPaidCallsOff: true })).kind).toBe('held');
    await stale(engine);
    await stale(engine);
    expect(sent.length).toBe(before);
    expect(await waiting(engine)).toEqual(['chats/private']);
    await holdPaidCallsOffPage(engine, [id]);
    await engine.setConfig('sync.cost_gate_min_usd', '100000');
    await stale(engine);
    expect(await waiting(engine)).toEqual(['chats/private']);
    await planPageEmbedding(engine, { id, compiled_truth: 'Notes.', timeline: '' } as never, [{ chunk_index: 0, chunk_text: 'Notes.' }], { liftPaidCallsOff: true });
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
    expect(await engine.getConfig(RELEASE_ASK_KEY)).toBeNull();
  });

  for (const [end, notice] of [['approved', 'the run looks first'], ['deleted', 'the run looks first'], ['approved', 'an agent looks first']] as const) onEach(`a question is over once every page it was about is ${end} (${notice}): a cheap day saved since starts by itself, a costly one is asked about anew`, async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/old-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    const day = 86_400_000;
    expect(await takeReleaseAskNotice(engine, `${notice}-${end}`, Date.now() + day)).not.toBeNull();
    const live = async () => (await waiting(engine)).filter(slug => !/old|more/.test(slug));
    const finish = (slugs: string) => engine.executeRaw(end === 'deleted' ? 'UPDATE pages SET deleted_at = now() WHERE slug LIKE $1'
      : "UPDATE page_embedding_budget b SET state = 'open', reason = NULL FROM pages p WHERE p.id = b.page_id AND p.slug LIKE $1", [slugs]);
    await finish('chats/old-%');
    await seed(engine, 'chats/new-cheap', 1, { hold: 'archive_backfill' });
    if (notice === 'an agent looks first') expect(await takeReleaseAskNotice(engine, `second-${end}`, Date.now() + day)).toBeNull();
    await stale(engine);
    await stale(engine);
    expect(await live()).toEqual([]);
    expect(await engine.getConfig(RELEASE_ASK_KEY)).toBeNull();

    for (let i = 0; i < 4; i++) await seed(engine, `chats/more-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    expect(await takeReleaseAskNotice(engine, `${notice}-${end}`, Date.now() + 2 * day)).not.toBeNull();
    await finish('chats/more-%');
    for (let i = 0; i < 4; i++) await seed(engine, `chats/last-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    expect((await live()).length).toBe(4);
    expect((await takeReleaseAskNotice(engine, `${notice}-${end}`, Date.now() + 3 * day))!.why).toContain('4 saved page(s) with 40 passages');
  });

  onEach('after a no to one source, later pages are judged by themselves: a cheap one starts, a costly source is asked about, the refused one stays', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/work-${i}`, 10, { hold: 'archive_backfill', sourceId: 'work' });
    await seed(engine, 'chats/journal', 3, { hold: 'archive_backfill', sourceId: 'home' });
    await stale(engine);
    const day = 86_400_000, look = (agent: string, days: number) => takeReleaseAskNotice(engine, agent, Date.now() + days * day);
    expect((await look('agent-no', 1))!.why).toContain('5 saved page(s) with 43 passages');
    await engine.executeRaw("UPDATE page_embedding_budget b SET state = 'open', reason = NULL FROM pages p WHERE p.id = b.page_id AND p.source_id = 'work'");
    await stale(engine);
    await seed(engine, 'chats/later-day', 1, { hold: 'archive_backfill' });
    await stale(engine);
    await stale(engine);
    expect(await waiting(engine)).toEqual(['chats/journal']);
    expect(await look('agent-no', 2)).toBeNull();

    for (let i = 0; i < 4; i++) await seed(engine, `chats/new-${i}`, 10, { hold: 'archive_backfill', sourceId: 'new' });
    await stale(engine);
    await stale(engine);
    expect((await waiting(engine)).length).toBe(5);
    expect((await look('agent-no', 3))!.why).toContain('5 saved page(s) with 43 passages');
    await stale(engine);
    expect(await look('agent-no', 4)).toBeNull();
  });

  onEach('agents that look at the same moment are each told once and share one count', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/held-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    let counts = 0;
    const counted = new Proxy(engine, { get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'executeRaw') return (sql: string, params?: unknown[]) => { if (sql.startsWith('WITH waiting AS')) counts++; return target.executeRaw(sql, params); };
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const agents = Array.from({ length: 12 }, (_, i) => `same-moment-${i}`), day = 86_400_000;
    const look = (days: number) => Promise.all(agents.map(agent => takeReleaseAskNotice(counted, agent, Date.now() + days * day)));
    expect((await look(1)).filter(Boolean).length).toBe(12);
    expect(counts).toBe(1);
    expect((await look(2)).filter(Boolean).length).toBe(0);
    expect(JSON.parse((await engine.getConfig(RELEASE_ASK_KEY))!).told.sort()).toEqual([...agents].sort());
  });

  onEach('a page held again for the same reason still belongs to the question about it', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/work-${i}`, 10, { hold: 'archive_backfill', sourceId: 'work' });
    const day = await seed(engine, 'chats/day', 1, { hold: 'archive_backfill', sourceId: 'home' });
    await stale(engine);
    await engine.executeRaw("UPDATE page_embedding_budget b SET state = 'open', reason = NULL FROM pages p WHERE p.id = b.page_id AND p.source_id = 'work'");
    await holdPageEmbedding(engine, day, 'archive_backfill');
    await stale(engine);
    await stale(engine);
    expect(await waiting(engine)).toEqual(['chats/day']);
  });

  onEach('a page whose own embedding job gave up for good is embedded by an ordinary run', async engine => {
    const requests = await requestFixture(engine);
    const failures = { embedding_attempts_exhausted: () => new Error('socket hang up'), embedding_configuration: () => new AIConfigError('no such model') };
    for (const [code, failure] of Object.entries(failures)) {
      const row = await requests.publish(await requests.admit(code));
      await installFixtureChunks(engine, code, [{ chunk_index: 0, chunk_text: `${code} passage`, chunk_source: 'compiled_truth', token_count: 4 }], { sourceId: requests.sourceId });
      await engine.executeRaw(`UPDATE persistence_effects e SET revision = p.knowledge_revision FROM pages p WHERE p.slug = $2 AND p.source_id = $3 AND e.request_id = $1::uuid AND e.kind = 'embedding'
        AND set_config('gbrain.persistence_protocol', '2', true) = '2'`, [row.id, code, requests.sourceId]);
      const effect = async () => (await engine.executeRaw<{ state: string; error_code: string | null }>("SELECT state, error_code FROM persistence_effects WHERE request_id = $1::uuid AND kind = 'embedding'", [row.id]))[0]!;
      for (let i = 0; i < 8 && (await effect()).state === 'queued'; i++) {
        await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at = CASE WHEN kind = 'embedding' THEN now() ELSE now() + interval '1 hour' END WHERE request_id = $1::uuid", [row.id]);
        await runPersistenceEffects(engine, { engine: engine.kind, embedding_disabled: false }, { hostId: localHostId(), limit: 1,
          embedding: { signature: currentEmbeddingSignature()!, model: MODEL, embed: async () => { throw failure(); } } });
      }
      expect(await effect()).toEqual({ state: 'failed', error_code: code });
    }
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
  });

  onEach('his own mark, a page over his limit, other holds and a page at its spend cap', async engine => {
    await seed(engine, 'notes/owner-mark', 1, { frontmatter: { embed_skip: { reason: 'owner' } } });
    await seed(engine, 'notes/owner-true', 1, { frontmatter: { embed_skip: true } });
    await seed(engine, 'notes/owner-mark-held', 1, { frontmatter: { embed_skip: { reason: 'owner' } }, hold: 'archive_backfill' });
    await seed(engine, 'notes/import', 1, { hold: 'call_import' });
    await seed(engine, 'notes/paid-off', 1, { hold: 'paid_calls_off' });
    await seed(engine, 'notes/junk', 1, { large: true, hold: 'sampled_markup_heavy' });
    const capped = await seed(engine, 'notes/capped', 1, { large: true, frontmatter: MARK });
    await engine.executeRaw("INSERT INTO page_embedding_budget (page_id, state, reason, spent_usd) VALUES ($1, 'capped', 'cap_reached', 2)", [capped]);
    await seed(engine, 'notes/over-limit', 1, { large: true, frontmatter: MARK });
    await engine.setConfig('content_sanity.bytes_block', '500000');
    const all = await waiting(engine);
    await stale(engine);
    expect(await waiting(engine)).toEqual(all);
    expect(sent).toEqual([]);

    await engine.unsetConfig('content_sanity.bytes_block');
    await stale(engine);
    await stale(engine);
    expect(await waiting(engine)).toEqual(all.filter(slug => slug !== 'notes/over-limit'));
    expect(await engine.executeRaw("SELECT state, reason FROM page_embedding_budget WHERE page_id = $1", [capped])).toEqual([{ state: 'capped', reason: 'cap_reached' }]);
  });

  onEach('over MCP the question reaches an agent that writes for the owner, once, and nobody else', async engine => {
    await seed(engine, 'chats/held', 2, { hold: 'archive_backfill' });
    await engine.setConfig(RELEASE_ASK_KEY, JSON.stringify({ pages: 1, passages: 2, est_usd: 9, told: [] }));
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    await engine.executeRaw("INSERT INTO access_members (id) VALUES ('owner-example'), ('bob-example') ON CONFLICT DO NOTHING");
    const agent = async (name: string, scopes: string[], member: string | null) => {
      const minted = await mintLegacyToken(engine, { name, scopes, takesHolders: ['world'], sourceGrant: ['default'] });
      if (member) await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, member]);
      return async (onBehalfOf?: string) => {
        const auth = await provider.verifyAccessToken(minted.token);
        const out = await dispatchToolCall(engine, 'get_stats', {}, { remote: true, transport: 'http', sourceId: 'default', auth, ...(onBehalfOf && { onBehalfOf: { requestMeta: { on_behalf_of: [onBehalfOf] } } }) } as never);
        if (onBehalfOf && out.isError) throw new Error(out.content[0]!.text);
        return JSON.stringify(out).includes('embedding_waits_for_approval');
      };
    };
    const reader = await agent('reader-example', ['read'], null), writer = await agent('writer-example', ['read', 'write'], null);
    const bob = await agent('bob-agent', ['read', 'write'], 'bob-example'), owner = await agent('owner-agent', ['read', 'write'], 'owner-example');
    const told = async () => JSON.parse((await engine.getConfig(RELEASE_ASK_KEY))!).told.length;
    try {
      await setOwner(engine, 'owner-example');
      expect([await reader(), await writer(), await bob()]).toEqual([false, false, false]);
      expect(await told()).toBe(0);
      expect([await owner(), await owner()]).toEqual([true, false]);
      expect(await told()).toBe(1);
      await engine.unsetConfig('access.owner_member');
      await engine.executeRaw('DELETE FROM access_tokens');
      await engine.executeRaw('DELETE FROM access_members');
      const other = await agent('other-example', ['read', 'write', 'admin'], null);
      const local = async (opts: Record<string, unknown> = {}) => JSON.stringify(await dispatchToolCall(engine, 'get_stats', {}, { remote: true, transport: 'stdio', sourceId: 'default', ...opts } as never)).includes('embedding_waits_for_approval');
      expect(await other()).toBe(false);
      await engine.executeRaw("INSERT INTO access_members (id) VALUES ('carol-example')");
      await engine.executeRaw("UPDATE access_tokens SET may_act_for = ARRAY['*'] WHERE name = 'other-example'");
      expect([await other('carol-example'), await local({ stdioMember: 'carol-example' })]).toEqual([false, false]);
      expect(await told()).toBe(1);
      await engine.executeRaw('DELETE FROM access_members');
      expect([await local(), await local()]).toEqual([true, false]);
      expect(await told()).toBe(2);
      await engine.setConfig('access.owner_member', 'owner-example');
      expect(await takeReleaseAskNotice(engine, 'owned-example', Date.now(), true)).toBeNull();
      await engine.unsetConfig('access.owner_member');
      await engine.setConfig('mcp.stdio_member', 'gone-example');
      expect(await takeReleaseAskNotice(engine, 'bound-example', Date.now(), true)).toBeNull();
      await engine.unsetConfig('mcp.stdio_member');
      await engine.setConfig('access.serves', 'several');
      expect(await takeReleaseAskNotice(engine, 'team-example', Date.now(), true)).toBeNull();
      await engine.unsetConfig('access.serves');
      expect(await takeReleaseAskNotice(engine, 'alone-example', Date.now(), true)).not.toBeNull();
    } finally {
      for (const key of ['mcp.stdio_member', 'access.serves']) await engine.unsetConfig(key);
      await engine.unsetConfig('access.owner_member');
      await engine.executeRaw('DELETE FROM access_tokens');
      await engine.executeRaw('DELETE FROM access_members');
    }
  });

  onEach('over the amount nothing opens, the agent is asked once, and tokenmax opens it', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/held-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    expect((await waiting(engine)).length).toBe(4);
    expect(sent).toEqual([]);

    const hour = 3_600_000, notice = await takeReleaseAskNotice(engine, 'agent-a', Date.now() + hour);
    expect(notice).toMatchObject({ code: 'embedding_waits_for_approval', kind: 'ask', fix: { argv: ['gbrain', 'embed', '--held', '--dry-run'], ask_user: true } });
    expect(notice!.why).toContain('4 saved page(s) with 40 passages');
    await stale(engine);
    expect(await takeReleaseAskNotice(engine, 'agent-a', Date.now() + 2 * hour)).toBeNull();
    expect(await takeReleaseAskNotice(engine, 'agent-b', Date.now() + 3 * hour)).not.toBeNull();

    await engine.setConfig('spend.posture', 'tokenmax');
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
    expect(await engine.getConfig(RELEASE_ASK_KEY)).toBeNull();
    expect(await takeReleaseAskNotice(engine, 'agent-c', Date.now() + 4 * hour)).toBeNull();
  });

  onEach('the question names what waits when it is asked, and is dropped once nothing does', async engine => {
    await costly(engine);
    for (let i = 0; i < 4; i++) await seed(engine, `chats/held-${i}`, 10, { hold: 'archive_backfill' });
    await stale(engine);
    const approve = (slugs: string) => engine.executeRaw(`UPDATE page_embedding_budget b SET state = 'open', reason = 'approved' FROM pages p WHERE p.id = b.page_id AND p.slug LIKE $1`, [slugs]);
    await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = 'chats/held-3'");
    await approve('chats/held-2');
    const day = 86_400_000, notice = await takeReleaseAskNotice(engine, 'agent-a', Date.now() + day);
    expect(notice!.why).toContain('2 saved page(s) with 20 passages');
    await approve('chats/%');
    expect(await takeReleaseAskNotice(engine, 'agent-b', Date.now() + 2 * day)).toBeNull();
    expect(await engine.getConfig(RELEASE_ASK_KEY)).toBeNull();
  });

  onEach('small amounts one after another stop at the same total, and an amount the owner set replaces it', async engine => {
    await costly(engine);
    let embedded = 0;
    for (let i = 0; i < 8; i++) {
      await seed(engine, `chats/slice-${i}`, 3, { hold: 'archive_backfill' });
      await stale(engine);
      embedded = i + 1 - (await waiting(engine)).length;
    }
    expect(embedded).toBeGreaterThan(0);
    expect(embedded).toBeLessThan(8);
    const spent = Number(await engine.getConfig(RELEASED_USD_KEY));
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(5);

    await engine.setConfig('sync.cost_gate_min_usd', 'off');
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
    await engine.setConfig('sync.cost_gate_min_usd', '0');
    await engine.unsetConfig('pricing.overrides');
    await seed(engine, 'chats/always-ask', 1, { hold: 'archive_backfill' });
    await stale(engine);
    expect(await waiting(engine)).toEqual(['chats/always-ask']);
  });

  onEach('a dry run changes nothing, and a run with an agreed price opens for the next run', async engine => {
    await seed(engine, 'chats/held', 2, { hold: 'archive_backfill' });
    await seed(engine, 'chats/marked', 2, { frontmatter: MARK });
    const state = () => engine.executeRaw('SELECT p.slug, p.frontmatter, b.state FROM pages p LEFT JOIN page_embedding_budget b ON b.page_id = p.id ORDER BY 1');
    const before = await state();
    await stale(engine, { dryRun: true });
    expect(await state()).toEqual(before);
    await stale(engine, { waiting: 'next_run', imagesFollow: true });
    expect(await state()).toEqual(before);
    await stale(engine, { waiting: 'next_run' });
    expect(sent).toEqual([]);
    expect((await waiting(engine)).length).toBe(2);
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
  });

  onEach('a job the user queued opens nothing, and an ordinary run does', async engine => {
    const job = { id: 1, name: 'embed', data: { stale: true, all: true }, signal: new AbortController().signal, updateProgress: async () => {}, updateTokens: async () => {}, isActive: async () => true, log: async () => {} } as never;
    if (engine.kind === 'postgres') { // a queued job needs a worker, which PGLite has none of
      await engine.executeRaw('DELETE FROM minion_jobs');
      await runJobsSubmit({ args: ['submit', 'embed-backfill', '--params', '{"sourceId":"default"}', '--yes'], engine, queue: new MinionQueue(engine) } as never);
      expect(await engine.executeRaw('SELECT data FROM minion_jobs')).toMatchObject([{ data: { sourceId: 'default', waiting: 'leave' } }]);
      await engine.executeRaw('DELETE FROM minion_jobs');
    }
    const runs = [() => makeEmbedHandler(engine)(job), () => makeEmbedCatchUpHandler(engine)(job), () => makeEmbedBackfillHandler(engine)({ ...(job as object), name: 'embed-backfill', data: { sourceId: 'default', waiting: 'leave' } } as never)];
    for (const [i, run] of runs.entries()) {
      await seed(engine, `chats/held-${i}`, 2, { hold: 'archive_backfill' });
      await run();
      expect(sent).toEqual([]);
      expect(await waiting(engine)).toEqual([`chats/held-${i}`]);
      expect(await engine.executeRaw("SELECT reason FROM page_embedding_budget WHERE state = 'held'")).toEqual([{ reason: 'archive_backfill' }]);
      await stale(engine);
      expect(await waiting(engine)).toEqual([]);
      sent = [];
    }
  });

  onEach('a save of a client whose paid calls are off keeps the page unpaid, whatever opened it before', async engine => {
    for (const hold of ['archive_backfill', 'archive_open_day', 'upgrade_backfill']) await holdPaidCallsOffPage(engine, [await seed(engine, `chats/${hold}`, 1, { hold })]);
    await holdPaidCallsOffPage(engine, [await seed(engine, 'chats/long', 1, { large: true, hold: 'archive_backfill' })]);
    await engine.executeRaw("UPDATE page_embedding_budget SET updated_at = now() - interval '3 days'");
    await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '3 days'");
    await stale(engine);
    expect(sent).toEqual([]);
    expect(await engine.executeRaw('SELECT b.state, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id ORDER BY p.slug')).toEqual(
      ['paid_calls_off:archive_backfill', 'paid_calls_off', 'paid_calls_off:archive_backfill', 'paid_calls_off:upgrade_backfill'].map(reason => ({ state: 'held', reason })));
  });

  onEach('a page that waits for the yes still waits for it after a save with paid calls off and a save by someone else', async engine => {
    await engine.setConfig('sync.cost_gate_min_usd', '0');
    const held = ['archive_backfill', 'upgrade_backfill', 'old_size_mark'];
    const ids: number[] = [];
    for (const hold of held) ids.push(await seed(engine, `chats/${hold}`, 2, { large: true, hold }));
    ids.push(await seed(engine, 'chats/small', 2, { hold: 'archive_backfill' }));
    ids.push(await seed(engine, 'chats/without-row', 2, { frontmatter: { transcript_archive: { embedding_hold: 'archive_backfill' } } }));
    await engine.executeRaw("UPDATE page_embedding_budget SET updated_at = now() - interval '3 days'");
    const rows = () => engine.executeRaw("SELECT p.slug, b.state, b.reason, b.updated_at < now() - interval '2 days' AS kept_time FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug <> 'chats/without-row' ORDER BY p.slug");
    const before = await rows();
    const plan = async (id: number, opts: Record<string, unknown>) => {
      const [page] = await engine.executeRaw<{ id: number; compiled_truth: string; timeline: string }>('SELECT id, compiled_truth, timeline FROM pages WHERE id = $1', [id]);
      return planPageEmbedding(engine, page as never, [{ chunk_index: 0, chunk_text: 'alice-example' }], opts);
    };
    await holdPaidCallsOffPage(engine, ids);
    await holdPaidCallsOffPage(engine, ids);
    await stale(engine);
    for (const id of ids) expect((await plan(id, {})).kind).toBe('held');
    for (const id of ids) expect((await plan(id, { liftPaidCallsOff: true })).kind).toBe('held');
    expect(await rows()).toEqual(before);
    await stale(engine);
    expect(sent).toEqual([]);
    expect((await waiting(engine)).length).toBe(ids.length);
    await engine.unsetConfig('sync.cost_gate_min_usd');
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
  });

  onEach('a page nobody held opens again with a save by someone whose paid calls are on', async engine => {
    const id = await seed(engine, 'notes/plain', 2);
    await holdPaidCallsOffPage(engine, [id]);
    expect((await planPageEmbedding(engine, { id, compiled_truth: 'Notes.', timeline: '' } as never, [{ chunk_index: 0, chunk_text: 'Notes.' }], { liftPaidCallsOff: true })).kind).toBe('unmetered');
    await stale(engine);
    expect(await waiting(engine)).toEqual([]);
  });

  onEach('a hold placed while the portion is being opened stays', async engine => {
    const id = await seed(engine, 'chats/held', 2, { hold: 'archive_backfill' });
    let calls = 0;
    const release = await releaseWaitingEmbeddings(engine, { assertOwned: async tx => {
      if (calls++ === 0) await tx!.executeRaw("UPDATE page_embedding_budget SET reason = 'call_import' WHERE page_id = $1", [id]);
    } });
    expect(release).toMatchObject({ pages: 0, passages: 0, est_usd: 0 });
    expect(await engine.executeRaw('SELECT state, reason FROM page_embedding_budget')).toEqual([{ state: 'held', reason: 'call_import' }]);
    expect(await engine.getConfig(RELEASED_USD_KEY)).toBeNull();
  });
});

describe('a brain that writes files', () => {
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const arms = process.env.DATABASE_URL ? [undefined, process.env.DATABASE_URL] : [undefined];
  for (const databaseUrl of arms) {
    test(`the mark goes without touching a file or Git, also beside an edit nobody imported yet (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, root }) => {
      await configure(engine);
      const sync = () => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true } as never);
      await sync();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb`, [JSON.stringify(MARK)]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision');
      // As the import that set the mark left it: the page is its file's last import.
      await engine.executeRaw(`UPDATE op_checkpoints o SET completed_keys = jsonb_set(o.completed_keys, '{0,revision}', to_jsonb(p.knowledge_revision::text))
        FROM pages p WHERE o.op = $1 AND o.fingerprint LIKE '%:' || p.id`, [SYNC_IMPORT_PROVENANCE_OP]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      appendFileSync(join(root, 'chats', 'edited.md'), '\nA local edit.\n');
      const files = () => ['edited', 'marked-in-file', 'quiet'].map(name => readFileSync(join(root, 'chats', `${name}.md`), 'utf8'));
      const before = { files: files(), head: git(root, 'rev-parse', 'HEAD'), status: git(root, 'status', '--porcelain') };

      await stale(engine);
      expect(await waiting(engine)).toEqual([]);
      expect({ files: files(), head: git(root, 'rev-parse', 'HEAD'), status: git(root, 'status', '--porcelain') }).toEqual(before);

      await sync();
      expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip'")).toEqual([]);
      expect(await engine.executeRaw("SELECT page_id FROM page_embedding_budget WHERE state <> 'open'")).toEqual([]);
      expect(files()).toEqual(before.files);
      await stale(engine);
      expect(await waiting(engine)).toEqual([]);

      for (const path of ['chats/quiet.md', 'kept/quiet.md']) appendFileSync(join(root, path), '\nA later edit.\n');
      git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qam', 'edit');
      await sync();
      // Under storage.keep_db a page that looks changed in the database wins over its file, so the edit would be written over.
      for (const slug of ['chats/quiet', 'kept/quiet']) {
        expect((await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE slug = $1', [slug]))[0]!.body).toContain('A later edit.');
        expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toContain('A later edit.');
      }
    }, { ...(databaseUrl && { databaseUrl }), setup: ({ root }) => {
      git(root, 'init', '-q');
      mkdirSync(join(root, 'chats'));
      mkdirSync(join(root, 'kept'));
      writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  keep_db:\n    - kept/\n');
      writeFileSync(join(root, 'kept', 'quiet.md'), '---\ntype: note\ntitle: Kept chat\n---\n\nalice-example met acme-example.\n');
      for (const name of ['edited', 'marked-in-file', 'quiet']) writeFileSync(join(root, 'chats', `${name}.md`), `---\ntype: note\ntitle: Long chat\n${name === 'marked-in-file' ? 'embed_skip:\n  reason: oversized\n  bytes: 1500000\n' : ''}---\n\nalice-example met acme-example about ${name}.\n`);
      git(root, 'add', '-A');
      git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qm', 'seed');
    } }), 240_000);

    test(`a page whose last save sync has not recorded loses its mark too, and a later edit of its file still arrives (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, root }) => {
      await configure(engine);
      const sync = () => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true } as never);
      await sync();
      const [saved] = await engine.executeRaw<{ request: string }>("SELECT revision_write_request_id::text AS request FROM pages WHERE slug = 'kept/quiet'");
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb', [JSON.stringify(MARK)]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision, revision_write_request_id = $1::uuid', [saved!.request]);
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [SYNC_IMPORT_PROVENANCE_OP]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await stale(engine);
      expect(await waiting(engine)).toEqual([]);

      appendFileSync(join(root, 'kept', 'quiet.md'), '\nA later edit.\n');
      git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qam', 'edit');
      await sync();
      expect((await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE slug = 'kept/quiet'"))[0]!.body).toContain('A later edit.');
      expect(readFileSync(join(root, 'kept', 'quiet.md'), 'utf8')).toContain('A later edit.');
      await stale(engine);
      expect(await waiting(engine)).toEqual([]);
    }, { ...(databaseUrl && { databaseUrl }), setup: ({ root }) => {
      git(root, 'init', '-q');
      mkdirSync(join(root, 'kept'));
      writeFileSync(join(root, 'gbrain.yml'), 'storage:\n  keep_db:\n    - kept/\n');
      writeFileSync(join(root, 'kept', 'quiet.md'), '---\ntype: note\ntitle: Kept chat\n---\n\nalice-example met acme-example.\n');
      git(root, 'add', '-A');
      git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qm', 'seed');
    } }), 240_000);

    test(`facts still come from a page whose mark went before they were read (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, ctx }) => {
      await configure(engine);
      const dims = (await readContentChunksEmbeddingDim(engine)).dims!;
      configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', embedding_model: MODEL, embedding_dimensions: dims, env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test-fake' } });
      const read: string[] = [], slugs = ['notes/job', 'notes/queued', 'notes/swept'];
      __setChatTransportForTests((async (input: unknown) => {
        read.push(slugs.find(slug => JSON.stringify(input).includes(`Seen in ${slug}.`)) ?? 'other');
        return { text: JSON.stringify({ facts: [{ fact: 'Alice Example leads platform reliability.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }] }), blocks: [], stopReason: 'end',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
      }) as never);
      const jobs = () => engine.executeRaw<{ id: number; slug: string; data: Record<string, unknown> }>("SELECT id, data->>'slug' AS slug, data FROM minion_jobs WHERE name = 'facts-absorb' AND status = 'waiting' ORDER BY id");
      const dispatch = async () => {
        for (let tries = 0; tries < 200; tries++) {
          await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
          if (!(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind = 'facts-backstop' AND state IN ('queued', 'running')")).length) return;
          await Bun.sleep(50);
        }
        throw new Error('the facts effects are still open');
      };
      try {
        await engine.setConfig('facts.extraction_enabled', 'true');
        await engine.setConfig('content_sanity.bytes_block', '500');
        for (const slug of slugs) await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
          content: `---\ntype: note\ntitle: Saved\n---\n\n${'Alice Example leads platform reliability at Acme Example. '.repeat(20)}\n\nSeen in ${slug}.\n` } });
        await settleManagedGitEffects(engine);
        await dispatch();
        await disposePersistenceConsumer(engine);
        await engine.unsetConfig('content_sanity.bytes_block');
        expect((await jobs()).map(job => job.slug).sort()).toEqual(slugs);
        // One page is still in the outbox (its mention links too), one has its job, and the queue lost the third.
        await engine.executeRaw("DELETE FROM minion_jobs WHERE data->>'slug' <> 'notes/job'");
        await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw("UPDATE persistence_effects SET state = 'queued', outcome = NULL, execution_token = NULL, next_attempt_at = now() WHERE kind = 'facts-backstop' AND data->>'slug' = 'notes/queued'");
          await tx.executeRaw(`INSERT INTO persistence_effects (request_id, kind, data, source_id, source_incarnation, worktree_id, revision, next_attempt_at)
            SELECT request_id, 'links', data, source_id, source_incarnation, worktree_id, revision, now() + interval '1 hour' FROM persistence_effects WHERE kind = 'facts-backstop' AND data->>'slug' = 'notes/queued'`);
        });

        // The effect worker is claiming the mention links right now: the mark goes without waiting for it.
        if (databaseUrl) await engine.transaction(async tx => {
          await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
          await tx.executeRaw("UPDATE persistence_effects SET attempts = attempts WHERE kind = 'links'");
          await stale(engine);
          expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip'")).toEqual([]);
        });
        await stale(engine);
        expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip'")).toEqual([]);
        expect(await engine.executeRaw("SELECT e.revision = p.knowledge_revision AS current FROM persistence_effects e JOIN pages p ON p.slug = e.data->>'slug' WHERE e.kind = 'links'")).toEqual([{ current: true }]);
        await dispatch();
        expect((await reconcileDueFactsPages(engine, { limit: 20 })).enqueued).toBe(1);
        const queued = await jobs();
        expect(queued.map(job => job.slug).sort()).toEqual(slugs);
        const signal = new AbortController().signal;
        for (const job of queued) await makeFactsAbsorbHandler(engine)({ id: Number(job.id), name: 'facts-absorb', data: job.data, attempts_made: 0, idempotency_key: null, signal, deadlineAtMs: null, shutdownSignal: signal,
          updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as never);
        expect(read.sort()).toEqual(slugs);
        expect(await engine.executeRaw("SELECT p.slug FROM pages p JOIN page_extraction_state s ON s.page_id = p.id AND s.pipeline = 'facts_backstop' WHERE s.outcome = 'covered_populated' ORDER BY 1")).toEqual(slugs.map(slug => ({ slug })));
      } finally { __setChatTransportForTests(null); }
    }, databaseUrl ? { databaseUrl } : {}), 240_000);

    for (const how of ['the stale run', 'reindex --oversized'] as const) test(`an accepted edit and a fact extraction under way survive ${how} (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, ctx }) => {
      await configure(engine);
      const dims = (await readContentChunksEmbeddingDim(engine)).dims!;
      configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', embedding_model: MODEL, embedding_dimensions: dims, env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test-fake' } });
      const writer = { ...ctx, config: { engine: engine.kind } } as typeof ctx;
      const content = (slug: string) => `---\ntype: note\ntitle: Saved\n---\n\n${'Alice Example leads platform reliability at Acme Example. '.repeat(20)}\n\nSeen in ${slug}.\n`;
      const marked = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip' ORDER BY 1")).map(page => page.slug);
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('content_sanity.bytes_block', '500');
      for (const slug of ['notes/edited', 'notes/read']) await submitPageMutation(writer, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(), content: content(slug) } });
      await settleManagedGitEffects(engine);
      await waitFor(async () => {
        await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
        return !(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state IN ('queued', 'running')")).length;
      }, { timeoutMs: 20_000, label: 'the effects of both saves' });
      await engine.unsetConfig('content_sanity.bytes_block');

      let edit: unknown, refused: unknown = null;
      const during: string[][] = [];
      // A model is reading one page, and an edit of the other is accepted while the folder is busy. The run comes now.
      __setChatTransportForTests((async () => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, 'default'))!))!;
        try {
          edit = await submitPageMutation({ ...writer, writeWaitMs: 200 } as typeof ctx, { operation: 'put_page', params: { slug: 'notes/edited', request_id: crypto.randomUUID(),
            expected_revision: (await engine.readPageSnapshot('notes/edited', { sourceId: 'default' }))!.revision, content: `${content('notes/edited')}\nA line the user added.\n` } }).catch(error => error);
          // Once as it waits for the folder, once as a write put behind an import.
          for (const state of ['queued', 'deferred']) {
            // The writer claims the edit now and then and lets it go again, because the folder is busy.
            if (state === 'deferred') await waitFor(() => engine.transaction(async tx => {
              await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true), set_config('gbrain.refresh_barrier', '1', true)");
              if (!(await tx.executeRaw("UPDATE persistence_requests SET state = 'running', execution_token = gen_random_uuid(), claim_expires_at = now() + interval '1 minute' WHERE slug = 'notes/edited' AND state = 'queued' RETURNING id")).length) return false;
              return (await tx.executeRaw("UPDATE persistence_requests SET state = 'deferred', deferred_import_from = 'an-earlier-commit', execution_token = NULL, claim_expires_at = NULL WHERE slug = 'notes/edited' AND state = 'running' RETURNING id")).length === 1;
            }), { timeoutMs: 20_000, label: 'the edit to be put behind an import' });
            if (how === 'the stale run') await stale(engine); else await runOversizedBackfill(engine);
            during.push(await marked());
          }
        } finally { await lock.release(); }
        return { text: JSON.stringify({ facts: [{ fact: 'Alice Example leads platform reliability.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }] }), blocks: [], stopReason: 'end',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
      }) as never);
      try {
        const [job] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id, data FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'slug' = 'notes/read'");
        const signal = new AbortController().signal;
        await makeFactsAbsorbHandler(engine)({ id: Number(job!.id), name: 'facts-absorb', data: job!.data, attempts_made: 0, idempotency_key: null, signal, deadlineAtMs: null, shutdownSignal: signal,
          updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] } as never);
      } catch (error) { refused = error; } finally { __setChatTransportForTests(null); }
      await waitFor(async () => !(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state IN ('queued', 'deferred', 'running', 'recovering')")).length, { timeoutMs: 20_000, label: 'the accepted edit' });
      expect(edit).toMatchObject({ code: 'write_pending' });
      expect({ during, refused, saved: (await engine.readPageSnapshot('notes/edited', { sourceId: 'default' }))!.page.compiled_truth!.includes('A line the user added.') })
        .toEqual({ during: [[], []], refused: null, saved: true });
      await settleManagedGitEffects(engine);
      await stale(engine);
      expect(await marked()).toEqual([]);
      expect(await waiting(engine)).toEqual([]);
    }, databaseUrl ? { databaseUrl } : {}), 240_000);

    test(`reindex --oversized stopped while its write waits leaves the page on hold when the owner set an amount (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, ctx }) => {
      await configure(engine);
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/long', request_id: crypto.randomUUID(), content: `---\ntype: note\ntitle: Long\n---\n\n${'alice-example met acme-example. '.repeat(60)}\n` } });
      await settleManagedGitEffects(engine);
      await stale(engine);
      await withManagedFixtureWrite(engine, ['default'], async tx => {
        await tx.executeRaw("UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb WHERE slug = 'notes/long'", [JSON.stringify(MARK)]);
        await tx.executeRaw("DELETE FROM content_chunks WHERE page_id = (SELECT id FROM pages WHERE slug = 'notes/long')");
        await tx.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/long'");
      });
      await engine.setConfig('sync.cost_gate_min_usd', '0');
      const lock = (await acquireWorktree((await getWorktreeBinding(engine, 'default'))!))!;
      try { expect((await withEnv({ GBRAIN_WRITE_WAIT_MS: '300' }, () => runOversizedBackfill(engine))).failed.length).toBe(1); } finally { await lock.release(); }
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/other', request_id: crypto.randomUUID(), content: '---\ntype: note\ntitle: Other\n---\n\nAnother note.\n' } });
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM pages p WHERE slug = 'notes/long' AND NOT frontmatter ? 'embed_skip' AND EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id)")).length > 0, { timeoutMs: 20_000, label: 'the waiting rewrite' });
      await settleManagedGitEffects(engine);
      sent = [];
      await stale(engine);
      await stale(engine);
      expect(sent.filter(text => text.includes('alice-example met'))).toEqual([]);
      expect(await engine.executeRaw("SELECT b.state, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug = 'notes/long'")).toEqual([{ state: 'held', reason: 'old_size_mark' }]);
    }, databaseUrl ? { databaseUrl } : {}), 240_000);

    for (const how of ['the stale run', 'reindex --oversized'] as const) {
      test(`a saved page whose file Git doesn't hold yet loses its mark through ${how} (${databaseUrl ? 'postgres' : 'pglite'})`, () => managedBrain(async ({ engine, ctx, root }) => {
        await configure(engine);
        const sync = () => performManagedSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true } as never);
        await sync();
        await engine.setConfig('content_sanity.bytes_block', '500');
        for (const slug of ['notes/saved', 'notes/edited', 'notes/off']) await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
          content: `---\ntype: note\ntitle: Saved\n---\n\n${'alice-example met acme-example. '.repeat(60)}\n\n${slug}\n` } });
        await settleManagedGitEffects(engine);
        await sync();
        await engine.unsetConfig('content_sanity.bytes_block');
        const file = (name: string) => join(root, 'notes', `${name}.md`);
        expect(git(root, 'status', '--porcelain')).toContain('?? notes/');
        expect(await waiting(engine)).toEqual(['notes/edited', 'notes/first', 'notes/off', 'notes/saved']);
        appendFileSync(file('edited'), '\nA local edit.\n');
        const [off] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/off'");
        await holdPaidCallsOffPage(engine, [off!.id]);
        const files = () => ['edited', 'off', 'saved'].map(name => readFileSync(file(name), 'utf8'));
        const rows = () => engine.executeRaw(`SELECT slug, trust_tier, write_origin, content_author, revision_write_request_id::text, revision_principal_kind, revision_principal_id, updated_at::text, compiled_truth,
          (SELECT count(*)::int FROM persistence_requests) AS requests FROM pages ORDER BY slug`);
        const before = { files: files(), rows: await rows() };
        expect(before.files[2]).toContain('embed_skip');

        if (how === 'reindex --oversized') {
          expect(await runOversizedBackfill(engine)).toMatchObject({ reindexed: 3, failed: [], remaining: 0 });
          expect(sent).toEqual([]);
        }
        await stale(engine);
        expect(await waiting(engine)).toEqual(['notes/off']);
        expect(await engine.executeRaw("SELECT slug FROM pages WHERE frontmatter ? 'embed_skip'")).toEqual([]);
        expect(await engine.executeRaw('SELECT state, reason FROM page_embedding_budget WHERE page_id = $1', [off!.id])).toEqual([{ state: 'held', reason: 'paid_calls_off' }]);
        expect({ files: files(), rows: (await rows()).filter(row => row.slug !== 'notes/first') }).toEqual({ files: before.files, rows: before.rows.filter(row => row.slug !== 'notes/first') });

        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/saved', request_id: crypto.randomUUID(), expected_revision: (await engine.readPageSnapshot('notes/saved', { sourceId: 'default' }))!.revision, content: '---\ntype: note\ntitle: Saved\n---\n\nSaved again.\n' } });
        await settleManagedGitEffects(engine);
        expect(readFileSync(file('saved'), 'utf8')).toContain('Saved again.');
        await sync();
        git(root, 'add', '-A');
        git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qm', 'saved');
        await sync();
        appendFileSync(file('off'), '\nA later edit.\n');
        git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qam', 'edit');
        await sync();
        const body = async (slug: string) => (await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE slug = $1', [slug]))[0]!.body;
        expect(await body('notes/edited')).toContain('A local edit.');
        expect(await body('notes/off')).toContain('A later edit.');
        expect(await body('notes/saved')).toContain('Saved again.');
        expect(readFileSync(file('off'), 'utf8')).toContain('A later edit.');
        await stale(engine);
        await stale(engine);
        expect((await waiting(engine)).filter(slug => slug !== 'notes/off')).toEqual([]);
      }, { ...(databaseUrl && { databaseUrl }), setup: ({ root }) => {
        git(root, 'init', '-q');
        mkdirSync(join(root, 'notes'));
        writeFileSync(join(root, 'notes', 'first.md'), '---\ntype: note\ntitle: First\n---\n\nalice-example met acme-example.\n');
        git(root, 'add', '-A');
        git(root, '-c', 'user.name=E', '-c', 'user.email=e@e.invalid', 'commit', '-qm', 'seed');
      } }), 240_000);
    }
  }
});
