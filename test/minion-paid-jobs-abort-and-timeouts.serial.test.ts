/**
 * #12521: Paid LLM/embedding Minion handlers must propagate `job.signal` (aborting
 * promptly with zero further provider calls and rethrowing so cancelled/timed-out
 * jobs never complete half-done or chain continuations) and carry long-job
 * timeout/lease defaults in `handler-timeouts.ts` so they are not dead-lettered
 * at the 5-minute null-default wall clock.
 *
 * Dual-engine: runs on PGLite by default and on PostgreSQL 16 via
 * `test/e2e/minion-paid-jobs-abort-and-timeouts-postgres.test.ts`.
 * Serial: installs the process-global gateway embed/chat transport test seams.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { EMBED_PROBE_TEXT } from '../src/core/embed-stale.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import {
  HANDLER_DEFAULT_LOCK_DURATION_MS,
  HANDLER_DEFAULT_TIMEOUT_MS,
  defaultLockDurationMsFor,
  defaultTimeoutMsFor,
} from '../src/core/minions/handler-timeouts.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { makeEmbedCatchUpHandler } from '../src/core/minions/handlers/embed-catch-up.ts';
import { makeEnrichHandler } from '../src/core/minions/handlers/enrich.ts';
import { makeExtractConversationFactsHandler } from '../src/core/minions/handlers/extract-conversation-facts.ts';
import { makeExtractHandler } from '../src/core/minions/handlers/extract.ts';
import { makeExtractTakesFromPagesHandler } from '../src/core/minions/handlers/extract-takes-from-pages.ts';
import { makeLoopsExtractHandler } from '../src/core/minions/handlers/loops-extract.ts';
import { makeChronicleExtractHandler } from '../src/core/minions/handlers/chronicle-extract.ts';
import { claimChronicleRow, releaseAbortedChronicleClaim } from '../src/core/chronicle/execute.ts';
import { readChronicleRow, upsertChronicleRow } from '../src/core/chronicle/ledger.ts';
import { enrichFingerprint, CHECKPOINT_OP as ENRICH_CP_OP } from '../src/commands/enrich.ts';
import {
  extractConversationFactsFingerprint,
  CHECKPOINT_OP as ECF_CP_OP,
} from '../src/commands/extract-conversation-facts.ts';
import { loadOpCheckpoint, recordCompleted } from '../src/core/op-checkpoint.ts';

const DIMS = 1536;
const EMBED_MODEL = 'openai:text-embedding-3-large';
const CHAT_MODEL = 'openai:gpt-4o-mini';

const EXPECTED_DEFAULTS: ReadonlyArray<{
  name: string;
  timeoutMs: number;
  lockDurationMs: number;
  protectedSubmit?: boolean;
  surviveAtMinutes: number;
}> = [
  { name: 'embed', timeoutMs: 60 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, surviveAtMinutes: 20 },
  { name: 'embed-catch-up', timeoutMs: 60 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, surviveAtMinutes: 20 },
  { name: 'enrich', timeoutMs: 30 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, surviveAtMinutes: 20 },
  { name: 'extract-conversation-facts', timeoutMs: 30 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, surviveAtMinutes: 20 },
  { name: 'extract', timeoutMs: 35 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, surviveAtMinutes: 20 },
  { name: 'extract-takes-from-pages', timeoutMs: 30 * 60 * 1000, lockDurationMs: 5 * 60 * 1000, protectedSubmit: true, surviveAtMinutes: 20 },
  { name: 'loops_extract', timeoutMs: 10 * 60 * 1000, lockDurationMs: 2 * 60 * 1000, surviveAtMinutes: 8 },
];

async function cleanState(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`
    TRUNCATE TABLE
      minion_jobs,
      open_loops,
      chronicle_page_state,
      facts,
      takes,
      links,
      timeline,
      content_chunks,
      pages
    RESTART IDENTITY CASCADE
  `).catch(async () => {
    for (const t of [
      'minion_jobs',
      'open_loops',
      'chronicle_page_state',
      'facts',
      'takes',
      'links',
      'timeline',
      'content_chunks',
      'pages',
    ]) {
      await engine.executeRaw(`DELETE FROM ${t}`).catch(() => {});
    }
  });
  await engine.executeRaw(`DELETE FROM config WHERE key IN (
    'takes.bootstrap_enabled',
    'loops.extraction_enabled',
    'sync.repo_path',
    'write_through.enabled',
    'extraction.date_grounding'
  ) OR key LIKE 'checkpoint:%'`).catch(() => {});
}

async function seedStaleEmbedPages(engine: BrainEngine, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    const slug = `notes/abort-stale-${String(i).padStart(2, '0')}`;
    await engine.putPage(slug, {
      type: 'note',
      title: slug,
      compiled_truth: `# ${slug}\n\nSynthetic note body for cancellation verification.`,
    });
    await installFixtureChunks(engine, slug, [
      { chunk_index: 0, chunk_text: `${slug} body text for embedding`, chunk_source: 'compiled_truth', token_count: 8 },
    ]);
  }
}

for (const backend of testBackends()) {
  describe(`#12521 paid minion handlers abort propagation & timeout/lease defaults (${backend})`, () => {
    let engine: BrainEngine;
    let queue: MinionQueue;
    let close: () => Promise<void>;
    let tmpDir: string;

    beforeAll(async () => {
      tmpDir = mkdtempSync(join(tmpdir(), `gbrain-12521-${backend}-`));
      ({ engine, close } = await isolatedSharedSkillsEngine(
        backend === 'postgres' ? requirePostgresTestDatabase() : undefined,
      ));
      queue = new MinionQueue(engine);
      configureGateway({
        embedding_model: EMBED_MODEL,
        embedding_dimensions: DIMS,
        chat_model: CHAT_MODEL,
        env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake' },
      });
    }, 120_000);

    afterAll(async () => {
      __setEmbedTransportForTests(null);
      __setChatTransportForTests(null);
      resetGateway();
      await close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      __setEmbedTransportForTests(null);
      __setChatTransportForTests(null);
      await cleanState(engine);
    });

    test('all 7 handlers carry explicit timeout_ms and lock_duration_ms defaults and survive past the 5m null-default wall clock', async () => {
      for (const spec of EXPECTED_DEFAULTS) {
        expect(HANDLER_DEFAULT_TIMEOUT_MS[spec.name]).toBe(spec.timeoutMs);
        expect(HANDLER_DEFAULT_LOCK_DURATION_MS[spec.name]).toBe(spec.lockDurationMs);
        expect(defaultTimeoutMsFor(spec.name)).toBe(spec.timeoutMs);
        expect(defaultLockDurationMsFor(spec.name)).toBe(spec.lockDurationMs);

        // 1. Submit-time stamping
        const submitted = await queue.add(
          spec.name,
          { sourceId: 'default' },
          undefined,
          spec.protectedSubmit ? { allowProtectedSubmit: true } : undefined,
        );
        expect(submitted.timeout_ms).toBe(spec.timeoutMs);
        expect(submitted.lock_duration_ms).toBe(spec.lockDurationMs);

        // 2. Claim-time COALESCE fallback for legacy NULL rows
        await engine.executeRaw(
          `UPDATE minion_jobs SET timeout_ms = NULL, timeout_at = NULL, lock_duration_ms = NULL WHERE id = $1`,
          [submitted.id],
        );
        const claimed = await queue.claim(`tok-${spec.name}`, 30_000, 'default', [spec.name]);
        expect(claimed).not.toBeNull();
        expect(claimed!.id).toBe(submitted.id);
        expect(claimed!.timeout_ms).toBe(spec.timeoutMs);
        expect(claimed!.lock_duration_ms).toBe(spec.lockDurationMs);
        expect(claimed!.timeout_at).toBeInstanceOf(Date);

        // 3. Wall-clock sweep does NOT dead-letter at surviveAtMinutes (past 5m null-default)
        await engine.executeRaw(
          `UPDATE minion_jobs SET started_at = now() - ($2::int * interval '1 minute') WHERE id = $1`,
          [submitted.id, spec.surviveAtMinutes],
        );
        const dead = await queue.handleWallClockTimeouts(30_000);
        expect(dead.some((j) => j.id === submitted.id)).toBe(false);
        const still = await queue.getJob(submitted.id);
        expect(still?.status).toBe('active');

        await queue.cancelJob(submitted.id);
      }
    }, 60_000);

    test('embed handler aborts promptly via job.signal with zero further provider calls', async () => {
      await seedStaleEmbedPages(engine, 8);
      const abort = new AbortController();
      const shutdown = new AbortController();
      let pageEmbedCalls = 0;

      __setEmbedTransportForTests((async (input: { values: string[]; abortSignal?: AbortSignal }) => {
        const isProbe = input.values.length === 1 && input.values[0] === EMBED_PROBE_TEXT;
        if (!isProbe) {
          pageEmbedCalls++;
          if (pageEmbedCalls === 1) {
            abort.abort(new Error('lock-lost'));
          }
        }
        return {
          embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
          usage: { tokens: input.values.length * 4 },
        };
      }) as never);

      const job = await queue.add('embed', { stale: true, batchSize: 1 });
      const claimed = await queue.claim('tok-embed-abort', 30_000, 'default', ['embed']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-embed-abort', abort.signal, shutdown.signal);

      await expect(makeEmbedHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(pageEmbedCalls).toBe(1);
      const remainingStale = await engine.countStaleChunks({ sourceId: 'default' });
      expect(remainingStale).toBeGreaterThanOrEqual(6);
    }, 60_000);

    test('embed-catch-up handler aborts promptly via job.signal with zero further provider calls', async () => {
      await seedStaleEmbedPages(engine, 8);
      const abort = new AbortController();
      const shutdown = new AbortController();
      let pageEmbedCalls = 0;

      __setEmbedTransportForTests((async (input: { values: string[]; abortSignal?: AbortSignal }) => {
        const isProbe = input.values.length === 1 && input.values[0] === EMBED_PROBE_TEXT;
        if (!isProbe) {
          pageEmbedCalls++;
          if (pageEmbedCalls === 1) {
            abort.abort(new Error('timeout'));
          }
        }
        return {
          embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
          usage: { tokens: input.values.length * 4 },
        };
      }) as never);

      const job = await queue.add('embed-catch-up', { sourceId: 'default', batchSize: 1 });
      const claimed = await queue.claim('tok-catchup-abort', 30_000, 'default', ['embed-catch-up']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-catchup-abort', abort.signal, shutdown.signal);

      await expect(makeEmbedCatchUpHandler(engine)(ctx)).rejects.toThrow('timeout');
      expect(pageEmbedCalls).toBe(1);
      const remainingStale = await engine.countStaleChunks({ sourceId: 'default' });
      expect(remainingStale).toBeGreaterThanOrEqual(6);
    }, 60_000);

    test('enrich handler aborts promptly via job.signal with zero further LLM calls', async () => {
      for (let i = 0; i < 6; i++) {
        const slug = `people/alice-example-${i}`;
        await engine.putPage(slug, {
          type: 'person',
          title: `Alice Example ${i}`,
          compiled_truth: `# Alice Example ${i}\n\nShort stub.`,
        });
        await engine.insertFacts(
          [
            {
              entity_slug: slug,
              fact: `Alice Example ${i} leads platform engineering at Acme Example and owns reliability metrics.`,
              kind: 'fact',
              confidence: 0.95,
              notability: 'high',
              source: 'test:seed',
              visibility: 'world',
              row_num: 1,
              source_markdown_slug: slug,
            },
          ],
          { source_id: 'default' },
        );
      }

      __setEmbedTransportForTests((async (input: { values: string[] }) => ({
        embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
        usage: { tokens: input.values.length * 4 },
      })) as never);

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;
      let sawAbortSignal = false;

      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        chatCalls++;
        if (opts.abortSignal) sawAbortSignal = true;
        abort.abort(new Error('lock-lost'));
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      });

      await queue.add('enrich', {
        sourceId: 'default',
        types: ['person'],
        workers: 1,
        limit: 6,
        minContextChars: 20,
        thinThreshold: 400,
      });
      const claimed = await queue.claim('tok-enrich-abort', 30_000, 'default', ['enrich']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-enrich-abort', abort.signal, shutdown.signal);

      await expect(makeEnrichHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(sawAbortSignal).toBe(true);
      expect(chatCalls).toBe(1);
    }, 60_000);

    test('extract-conversation-facts handler aborts promptly via job.signal with zero further LLM calls', async () => {
      for (let i = 0; i < 5; i++) {
        const slug = `conversations/abort-conv-${i}`;
        await engine.putPage(slug, {
          type: 'conversation',
          title: `Conversation ${i}`,
          frontmatter: { date: '2026-05-01' },
          compiled_truth: [
            `# Conversation ${i}`,
            '',
            '## 2026-05-01T10:00:00Z',
            'user: Alice Example joined Acme Example as VP of Engineering in May 2026.',
            'assistant: Noted that Alice Example joined Acme Example as VP of Engineering.',
            'user: Bob Example also moved to Lisbon last month.',
            'assistant: Recorded Bob Example moving to Lisbon.',
          ].join('\n'),
        });
      }

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;
      let sawAbortSignal = false;

      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        chatCalls++;
        if (opts.abortSignal) sawAbortSignal = true;
        abort.abort(new Error('lock-lost'));
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      });

      await queue.add('extract-conversation-facts', {
        sourceId: 'default',
        workers: 1,
        limit: 5,
      });
      const claimed = await queue.claim('tok-ecf-abort', 30_000, 'default', ['extract-conversation-facts']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-ecf-abort', abort.signal, shutdown.signal);

      await expect(makeExtractConversationFactsHandler(engine)(ctx)).rejects.toThrow();
      expect(sawAbortSignal).toBe(true);
      expect(chatCalls).toBe(1);
    }, 60_000);

    test('extract handler aborts promptly via job.signal, skips mention pass, and queues no continuation', async () => {
      await engine.putPage('people/alice-example', {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: '# Alice Example\n\nWorks at [[companies/acme-example]].',
      });
      await engine.putPage('companies/acme-example', {
        type: 'company',
        title: 'Acme Example',
        compiled_truth: '# Acme Example\n\nFounded with Alice Example.',
      });
      for (let i = 0; i < 6; i++) {
        await engine.putPage(`notes/extract-abort-${i}`, {
          type: 'note',
          title: `Extract Note ${i}`,
          compiled_truth: `# Extract Note ${i}\n\nMet Alice Example at [[companies/acme-example]].`,
        });
      }

      const abort = new AbortController();
      const shutdown = new AbortController();
      abort.abort(new Error('lock-lost'));

      await queue.add('extract', { stale: true, sourceId: 'default' });
      const claimed = await queue.claim('tok-extract-abort', 30_000, 'default', ['extract']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-extract-abort', abort.signal, shutdown.signal);

      await expect(makeExtractHandler(engine)(ctx)).rejects.toThrow('lock-lost');

      // Zero continuation jobs queued
      const continuations = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM minion_jobs WHERE name = 'extract' AND id <> $1`,
        [claimed!.id],
      );
      expect(continuations.length).toBe(0);

      // Zero links extracted and mention pass skipped
      const links = await engine.executeRaw<{ count: string | number }>(`SELECT COUNT(*) AS count FROM links`);
      expect(Number(links[0]?.count ?? 0)).toBe(0);
    }, 60_000);

    test('extract-takes-from-pages handler forwards job.signal to chat and stops after abort', async () => {
      const takesRepo = join(tmpDir, 'takes-repo');
      mkdirSync(join(takesRepo, 'concepts'), { recursive: true });
      await engine.setConfig('takes.bootstrap_enabled', 'true');
      await engine.setConfig('sync.repo_path', takesRepo);

      for (let i = 0; i < 5; i++) {
        const slug = `concepts/takes-abort-${i}`;
        const body =
          `# Takes Concept ${i}\n\n` +
          'Acme Example will grow developer adoption by 3x this year because local-first memory eliminates latency and cloud lock-in. '.repeat(4);
        writeFileSync(join(takesRepo, `${slug}.md`), body, 'utf8');
        await engine.putPage(slug, {
          type: 'concept',
          title: `Takes Concept ${i}`,
          compiled_truth: body,
        });
      }

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;
      let sawAbortSignal = false;

      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        chatCalls++;
        if (opts.abortSignal) sawAbortSignal = true;
        abort.abort(new Error('lock-lost'));
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      });

      await queue.add(
        'extract-takes-from-pages',
        { sourceId: 'default', maxPages: 5 },
        undefined,
        { allowProtectedSubmit: true },
      );
      const claimed = await queue.claim('tok-takes-abort', 30_000, 'default', ['extract-takes-from-pages']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-takes-abort', abort.signal, shutdown.signal);

      await expect(makeExtractTakesFromPagesHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(sawAbortSignal).toBe(true);
      expect(chatCalls).toBe(1);
    }, 60_000);

    test('loops_extract handler forwards job.signal to chat and skips escalation retry and writes on abort', async () => {
      await engine.setConfig('loops.extraction_enabled', 'true');
      const slug = 'emails/abort-loop-thread';
      await engine.putPage(slug, {
        type: 'email',
        title: 'Q3 Roadmap Follow-up',
        compiled_truth: [
          'From: alice@acme-example.com',
          'Date: 2026-05-01T10:00:00Z',
          '',
          'I will send the updated roadmap deck by Friday.',
        ].join('\n'),
        frontmatter: {
          thread_id: 'thread-abort-1',
          from: 'alice@acme-example.com',
          senders: ['alice@acme-example.com'],
          date: '2026-05-01T10:00:00Z',
        },
      });

      // Mid-flight abort on a length-truncated first response: must NOT escalate to a second paid call.
      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;
      let sawAbortSignal = false;

      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        chatCalls++;
        if (opts.abortSignal) sawAbortSignal = true;
        abort.abort(new Error('lock-lost'));
        return {
          text: '{"commitments":',
          blocks: [],
          model: CHAT_MODEL,
          providerId: 'openai',
          stopReason: 'length',
          usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      await queue.add('loops_extract', { slug, sourceId: 'default', threadId: 'thread-abort-1' });
      const claimed = await queue.claim('tok-loops-abort', 30_000, 'default', ['loops_extract']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-loops-abort', abort.signal, shutdown.signal);

      await expect(makeLoopsExtractHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(sawAbortSignal).toBe(true);
      expect(chatCalls).toBe(1);

      const loops = await engine.executeRaw<{ id: number }>(`SELECT id FROM open_loops`);
      expect(loops.length).toBe(0);

      // Pre-aborted signal makes zero LLM calls
      const preAbort = new AbortController();
      preAbort.abort(new Error('cancelled'));
      const ctx2 = buildJobContext(engine, queue, claimed!, 'tok-loops-abort-2', preAbort.signal, shutdown.signal);
      await expect(makeLoopsExtractHandler(engine)(ctx2)).rejects.toThrow('cancelled');
      expect(chatCalls).toBe(1);
    }, 60_000);

    test('chronicle_extract handler forwards job.signal to judge chat call and rethrows on abort', async () => {
      const slug = 'meetings/abort-chronicle-meeting';
      await engine.putPage(slug, {
        type: 'meeting',
        title: 'Product Review',
        compiled_truth: [
          '# Product Review',
          '',
          'Date: 2026-05-01',
          'Alice Example and Bob Example shipped the v2 milestone and announced the launch on May 1, 2026.',
        ].join('\n'),
        frontmatter: {
          date: '2026-05-01',
        },
      });

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;
      let sawAbortSignal = false;

      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        chatCalls++;
        if (opts.abortSignal) sawAbortSignal = true;
        abort.abort(new Error('worker-shutdown'));
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      });

      await queue.add('chronicle_extract', { slug, sourceId: 'default' });
      const claimed = await queue.claim('tok-chronicle-abort', 30_000, 'default', ['chronicle_extract']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-chronicle-abort', abort.signal, shutdown.signal);

      await expect(makeChronicleExtractHandler(engine)(ctx)).rejects.toThrow();
      expect(sawAbortSignal).toBe(true);
      expect(chatCalls).toBe(1);

      // Aborted row must keep next_attempt_at set (recoverable by chronicle cycle on terminal timeout)
      const [abortedRow] = await engine.executeRaw<{ state: string; reason: string | null; next_attempt_at: unknown }>(
        `SELECT state, reason, next_attempt_at FROM chronicle_page_state WHERE slug = $1`,
        [slug],
      );
      expect(abortedRow?.state).toBe('failed');
      expect(abortedRow?.reason).toBe('aborted');
      expect(abortedRow?.next_attempt_at).not.toBeNull();

      // Retrying after a transient worker abort must re-claim and invoke the judge
      // rather than silently completing as skipped:queued_for_cycle.
      const retryAbort = new AbortController();
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        chatCalls++;
        return {
          text: '{"events":[]}',
          blocks: [],
          model: CHAT_MODEL,
          providerId: 'openai',
          stopReason: 'end',
          usage: { input_tokens: 20, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const retryCtx = buildJobContext(engine, queue, claimed!, 'tok-chronicle-retry', retryAbort.signal, shutdown.signal);
      const retryResult = (await makeChronicleExtractHandler(engine)(retryCtx)) as { status?: string; reason?: string };
      expect(retryResult.reason).not.toBe('queued_for_cycle');
      expect(chatCalls).toBe(2);

      // Lease-fencing negative path: a stale worker aborting after another worker re-claimed
      // the row with a newer next_attempt_at must NOT clobber the peer's pending lease.
      const fenceSlug = 'meetings/abort-chronicle-fence';
      await engine.putPage(fenceSlug, {
        type: 'meeting',
        title: 'Lease Fence Check',
        compiled_truth: '# Lease Fence Check\n\nDate: 2026-05-02\nAlice Example reviewed the launch milestone.',
        frontmatter: { date: '2026-05-02' },
      });
      const snap = await engine.readPageSnapshot(fenceSlug, { sourceId: 'default' });
      const key = { sourceId: 'default', pageId: Number(snap!.page.id), contentHash: String(snap!.page.content_hash) };
      await upsertChronicleRow(engine, { ...key, slug: fenceSlug, state: 'pending', reason: null, trigger: 'backfill', nextAttemptAt: null });
      const staleRow = await readChronicleRow(engine, key);
      const staleClaim = await claimChronicleRow(engine, staleRow!);
      expect(staleClaim).not.toBeNull();
      await engine.executeRaw(
        `UPDATE chronicle_page_state SET next_attempt_at = now() + interval '30 minutes' WHERE source_id=$1 AND page_id=$2 AND content_hash=$3`,
        [staleClaim!.source_id, Number(staleClaim!.page_id), staleClaim!.content_hash],
      );
      await releaseAbortedChronicleClaim(engine, staleClaim!);
      const peerAfter = await readChronicleRow(engine, key);
      expect(peerAfter?.state).toBe('pending');
      expect(peerAfter?.reason).toBeNull();
    }, 60_000);

    test('MinionWorker end-to-end cancel stops embed mid-run without further provider calls or completion', async () => {
      await seedStaleEmbedPages(engine, 20);
      let pageEmbedCalls = 0;
      let cancelled = false;
      let jobId = 0;

      __setEmbedTransportForTests((async (input: { values: string[]; abortSignal?: AbortSignal }) => {
        const isProbe = input.values.length === 1 && input.values[0] === EMBED_PROBE_TEXT;
        if (!isProbe) {
          pageEmbedCalls++;
          if (pageEmbedCalls === 1 && !cancelled) {
            cancelled = true;
            await queue.cancelJob(jobId);
          }
          // 400ms per call so the 2.5s lease renewal tick fires well before 20 pages finish
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 400);
            input.abortSignal?.addEventListener('abort', () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          });
        }
        return {
          embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
          usage: { tokens: input.values.length * 4 },
        };
      }) as never);

      // Short lock duration (5s min clamp -> renewal every 2.5s? Wait: pass lockDuration=500ms on worker
      // and explicit lock_duration_ms=5000 is clamped; instead let renewal run quickly with 5000ms lease -> 2.5s tick).
      const added = await queue.add('embed', { stale: true, batchSize: 1 }, { lock_duration_ms: 5_000 });
      jobId = added.id;

      const worker = new MinionWorker(engine, {
        pollInterval: 20,
        lockDuration: 5_000,
        healthCheckInterval: 0,
        stalledInterval: 600_000,
      });
      worker.register('embed', makeEmbedHandler(engine));
      const runPromise = worker.start();

      // Wait until cancellation is triggered and worker settles the job
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (cancelled) {
          const row = await queue.getJob(jobId);
          const inFlight = (worker as unknown as { inFlight: Map<number, unknown> }).inFlight.size;
          if (row?.status === 'cancelled' && inFlight === 0) break;
        }
        await Bun.sleep(50);
      }

      worker.stop();
      await runPromise;

      const finalJob = await queue.getJob(jobId);
      expect(finalJob?.status).toBe('cancelled');
      // Must stop well before all 20 pages (only calls before the 2.5s renewal tick fired)
      expect(pageEmbedCalls).toBeLessThan(15);
      const staleAfter = await engine.countStaleChunks({ sourceId: 'default' });
      expect(staleAfter).toBeGreaterThan(0);
    }, 30_000);

    test('MinionWorker per-job timeout aborts embed and fails the job instead of completing half-done', async () => {
      await seedStaleEmbedPages(engine, 12);
      let pageEmbedCalls = 0;

      __setEmbedTransportForTests((async (input: { values: string[]; abortSignal?: AbortSignal }) => {
        const isProbe = input.values.length === 1 && input.values[0] === EMBED_PROBE_TEXT;
        if (!isProbe) {
          pageEmbedCalls++;
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 250);
            input.abortSignal?.addEventListener('abort', () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          });
        }
        return {
          embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
          usage: { tokens: input.values.length * 4 },
        };
      }) as never);

      const added = await queue.add('embed', { stale: true, batchSize: 1 }, { timeout_ms: 400, max_attempts: 1 });
      const worker = new MinionWorker(engine, {
        pollInterval: 20,
        lockDuration: 10_000,
        healthCheckInterval: 0,
        stalledInterval: 600_000,
      });
      worker.register('embed', makeEmbedHandler(engine));
      const runPromise = worker.start();

      const deadline = Date.now() + 10_000;
      let row = await queue.getJob(added.id);
      while (Date.now() < deadline && row?.status !== 'dead' && row?.status !== 'completed') {
        await Bun.sleep(40);
        row = await queue.getJob(added.id);
      }

      worker.stop();
      await runPromise;

      const finalJob = await queue.getJob(added.id);
      expect(finalJob?.status).toBe('dead');
      expect(finalJob?.error_text).toContain('aborted: timeout');
      expect(pageEmbedCalls).toBeLessThan(12);
      const staleAfter = await engine.countStaleChunks({ sourceId: 'default' });
      expect(staleAfter).toBeGreaterThan(0);
    }, 30_000);

    test('enrich handler lock-lost during synthesis neither publishes the page nor overwrites op_checkpoints', async () => {
      const slug = 'people/alice-lock-lost';
      const originalBody = '# Alice Lock-Lost\n\nBrief stub.';
      await engine.putPage(slug, {
        type: 'person',
        title: 'Alice Lock-Lost',
        compiled_truth: originalBody,
      });
      await engine.insertFacts(
        [
          {
            entity_slug: slug,
            fact: 'Alice Lock-Lost leads platform engineering at Acme Example and owns quarterly reliability reviews.',
            kind: 'fact',
            confidence: 0.95,
            notability: 'high',
            source: 'test:seed',
            visibility: 'world',
            row_num: 1,
            source_markdown_slug: slug,
          },
        ],
        { source_id: 'default' },
      );
      __setEmbedTransportForTests((async (input: { values: string[] }) => ({
        embeddings: input.values.map(() => new Array(DIMS).fill(0.001)),
        usage: { tokens: input.values.length * 4 },
      })) as never);

      const cpKey = {
        op: ENRICH_CP_OP,
        fingerprint: enrichFingerprint({
          sourceId: 'default',
          types: ['person'],
          order: 'inbound-links',
          thinThreshold: 400,
          model: CHAT_MODEL,
          minContextChars: 20,
        }),
      };

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;

      __setChatTransportForTests(async (): Promise<ChatResult> => {
        chatCalls++;
        await recordCompleted(engine, cpKey, ['default:people/reclaimed-by-peer']);
        abort.abort(new Error('lock-lost'));
        return {
          text: '# Alice Lock-Lost\n\nAlice Lock-Lost is VP Engineering at Acme Example, leading reliability reviews across the platform.',
          blocks: [],
          model: CHAT_MODEL,
          providerId: 'openai',
          stopReason: 'end',
          usage: { input_tokens: 40, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      await queue.add('enrich', {
        sourceId: 'default',
        types: ['person'],
        order: 'inbound-links',
        model: CHAT_MODEL,
        workers: 1,
        limit: 5,
        minContextChars: 20,
        thinThreshold: 400,
      });
      const claimed = await queue.claim('tok-enrich-lock-lost', 30_000, 'default', ['enrich']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-enrich-lock-lost', abort.signal, shutdown.signal);

      await expect(makeEnrichHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(chatCalls).toBe(1);

      const pageAfter = await engine.getPage(slug, { sourceId: 'default' });
      expect(pageAfter?.compiled_truth).toBe(originalBody);
      expect(pageAfter?.frontmatter?.enriched_at).toBeUndefined();

      const cpAfter = await loadOpCheckpoint(engine, cpKey);
      expect(cpAfter).toContain('default:people/reclaimed-by-peer');
    }, 60_000);

    test('extract-conversation-facts handler with slugs rethrows plain-Error lock-lost without overwriting op_checkpoints', async () => {
      const slugs = ['conversations/slug-lock-0', 'conversations/slug-lock-1'];
      for (const slug of slugs) {
        await engine.putPage(slug, {
          type: 'conversation',
          title: slug,
          frontmatter: { date: '2026-05-01' },
          compiled_truth: [
            '# ' + slug,
            '',
            '## 2026-05-01T10:00:00Z',
            'user: Alice Example joined Acme Example as VP of Engineering in May 2026.',
            'assistant: Noted that Alice Example joined Acme Example as VP of Engineering.',
            'user: Bob Example also moved to Lisbon last month.',
            'assistant: Recorded Bob Example moving to Lisbon.',
          ].join('\n'),
        });
      }

      const cpKey = {
        op: ECF_CP_OP,
        fingerprint: extractConversationFactsFingerprint({ sourceId: 'default' }),
      };

      const abort = new AbortController();
      const shutdown = new AbortController();
      let chatCalls = 0;

      __setChatTransportForTests(async (): Promise<ChatResult> => {
        chatCalls++;
        await recordCompleted(engine, cpKey, ['conversations/reclaimed-by-peer::1']);
        abort.abort(new Error('lock-lost'));
        throw new Error('lock-lost');
      });

      await queue.add('extract-conversation-facts', {
        sourceId: 'default',
        slugs,
        workers: 1,
      });
      const claimed = await queue.claim('tok-ecf-slugs-lock', 30_000, 'default', ['extract-conversation-facts']);
      const ctx = buildJobContext(engine, queue, claimed!, 'tok-ecf-slugs-lock', abort.signal, shutdown.signal);

      await expect(makeExtractConversationFactsHandler(engine)(ctx)).rejects.toThrow('lock-lost');
      expect(chatCalls).toBe(1);

      const cpAfter = await loadOpCheckpoint(engine, cpKey);
      expect(cpAfter).toContain('conversations/reclaimed-by-peer::1');
    }, 60_000);

    test('extract handler stops mid-run after batch 1 on abort, skips mention pass, and queues no continuation', async () => {
      await engine.putPage('people/alice-mid', {
        type: 'person',
        title: 'Alice Mid',
        compiled_truth: '# Alice Mid\n\nWorks at [[companies/acme-mid]].',
      });
      await engine.putPage('companies/acme-mid', {
        type: 'company',
        title: 'Acme Mid',
        compiled_truth: '# Acme Mid\n\nFounded with Alice Mid.',
      });
      for (let i = 0; i < 6; i++) {
        await engine.putPage('notes/extract-mid-' + i, {
          type: 'note',
          title: 'Extract Mid ' + i,
          compiled_truth: '# Extract Mid ' + i + '\n\nMet Alice Mid at [[companies/acme-mid]].',
        });
      }

      const abort = new AbortController();
      const shutdown = new AbortController();
      let listCalls = 0;
      const origList = engine.listStalePagesForExtraction.bind(engine);
      const wrappedEngine = Object.create(engine) as BrainEngine;
      wrappedEngine.listStalePagesForExtraction = async (opts) => {
        listCalls++;
        if (listCalls === 1) {
          return origList({ ...opts, batchSize: 2 });
        }
        abort.abort(new Error('lock-lost'));
        return origList({ ...opts, batchSize: 2 });
      };

      await queue.add('extract', { stale: true, sourceId: 'default' });
      const claimed = await queue.claim('tok-extract-mid-abort', 30_000, 'default', ['extract']);
      const ctx = buildJobContext(wrappedEngine, queue, claimed!, 'tok-extract-mid-abort', abort.signal, shutdown.signal);

      await expect(makeExtractHandler(wrappedEngine)(ctx)).rejects.toThrow('lock-lost');
      expect(listCalls).toBeGreaterThanOrEqual(2);

      const links = await engine.executeRaw<{ count: string | number }>('SELECT COUNT(*) AS count FROM links');
      expect(Number(links[0]?.count ?? 0)).toBeGreaterThan(0);

      const continuations = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM minion_jobs WHERE name = 'extract' AND id <> $1",
        [claimed!.id],
      );
      expect(continuations.length).toBe(0);
    }, 60_000);
  });
}
