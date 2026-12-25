/**
 * GST-6699 / gbrain#11579: deterministic offline regression suite for bounded
 * whole-page conversation extraction retries. Shared by the PGLite wrapper
 * (test/conversation-facts-whole-page-retry-bound.serial.test.ts) and the
 * Postgres wrapper (test/e2e/conversation-facts-whole-page-retry-bound-postgres.test.ts).
 *
 * Exercises the real production extractor (extractFactsFromTurnWithOutcome)
 * through the fake gateway transport seam (__setChatTransportForTests) with
 * zero live provider calls and no mock.module().
 *
 * 1. Protects: persistently malformed whole-page windows (3w/W2 and 10w/W10)
 *    stop after 3 qualifying failed runs ([3,3,3,0,0] and [11,3,3,0,0]
 *    extractor calls across 5 runs), write 0 terminal/non-extractable/partial
 *    facts, preserve prior active facts, record extraction_retry_paused in
 *    page_extraction_state, and recover cleanly under retryPaused: true
 *    without rebilling completed or unpaused healthy siblings; preserves 2-run
 *    transient auto-recovery, valid empty {"facts":[]} completion, and
 *    rotating-window non-pause controls.
 * 2. Fails when: whole-page malformed runs keep re-billing healthy earlier
 *    windows past run 3, write terminal/partial rows on failure, retire prior
 *    facts before full commit, rebill healthy siblings under retryPaused,
 *    prematurely pause after 1-2 transient runs or rotating windows, or treat
 *    valid empty extractions as failures.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, spyOn } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatOpts,
  type ChatResult,
} from '../../src/core/ai/gateway.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../../src/core/search/embedding-column.ts';
import {
  NON_EXTRACTABLE_AUDIT_SOURCE,
  PER_SEGMENT_SOURCE_PREFIX,
  findFreshExtractionOutcomes,
  TERMINAL_AUDIT_SOURCE,
  parseConversationMessages,
  parseArgs,
  runExtractConversationFacts,
  runExtractConversationFactsCore as runCore,
  splitIntoSegments,
  type ExtractConversationFactsCoreOpts,
  type ExtractConversationFactsResult,
} from '../../src/commands/extract-conversation-facts.ts';
import { SLOT_TAG_SYSTEM } from '../../src/core/facts/slot-tagging.ts';
import { extractionInputTruncatedEntry } from '../../src/commands/doctor/checks/extraction-input.ts';
import { computeConversationFactsBacklogCheck } from '../../src/commands/doctor/checks/search-eval.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import { listExtractionInputReceipts } from '../../src/core/engine-sql/doctor-derived.ts';
import { _resetLlmCacheForTests } from '../../src/core/conversation-parser/llm-base.ts';
import { BudgetExhausted } from '../../src/core/budget/budget-tracker.ts';
import { managedBrain } from './managed-brain.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { withEnv } from './with-env.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../../src/core/persistence/protocol.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { __setMaintenanceWriteWaitForTests } from '../../src/core/persistence/maintenance-wait.ts';
import { makeExtractConversationFactsHandler } from '../../src/core/minions/handlers/extract-conversation-facts.ts';
import { exitCodeForCode } from '../../src/core/error-catalogue.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as body from '../../src/core/conversation-parser/body.ts';
import * as locks from '../../src/core/db-lock.ts';
import * as extraction from '../../src/commands/extract-conversation-facts.ts';
import { runIngestFacts } from '../../src/core/transcripts/ingest-facts.ts';
import { runPhaseConversationFactsBackfill } from '../../src/core/cycle/conversation-facts-backfill.ts';

const TEST_MODEL = 'anthropic:claude-haiku-4-5-20251001';
const TEST_SLUG_PREFIX = 'conversations/whole-page-retry-';
const MARKER_RE = /\[([^\]#]+)#W(\d+)\]/;

/** Runs inside a stubbed model call, before it answers, so a test can change the page mid-run. */
let duringModelCall: ((windowNum: number) => Promise<void>) | null = null;

interface RecordedCall {
  slug: string;
  windowNum: number;
  isInlineRetry: boolean;
}

function fmtTurn(speaker: string, date: string, time: string, body: string): string {
  return `**${speaker}** (${date} ${time}): ${body}`;
}

/** Build a deterministic inline whole-page transcript with exactly `windowCount` gap-separated windows. */
function buildWindowedTranscript(slug: string, windowCount: number): string {
  const lines: string[] = [];
  for (let w = 1; w <= windowCount; w++) {
    const day = String(w).padStart(2, '0');
    const date = `2026-04-${day}`;
    lines.push(fmtTurn('Alice Example', date, '9:00 AM', `[${slug}#W${w}] Let us lock schedule option ${w} for Acme Example.`));
    lines.push(fmtTurn('Bob Demo', date, '9:01 AM', `[${slug}#W${w}] Confirmed schedule option ${w} for Acme Example.`));
  }
  return lines.join('\n');
}

function makeChatResult(text: string): ChatResult {
  return {
    text,
    blocks: [{ type: 'text', text }],
    stopReason: 'end',
    model: TEST_MODEL,
    providerId: 'anthropic',
    usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
  };
}

function promptTextOf(opts: ChatOpts): string {
  return opts.messages
    .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');
}

async function seedConversationPage(engine: BrainEngine, slug: string, title: string, windowCount: number): Promise<void> {
  const body = buildWindowedTranscript(slug, windowCount);
  const segs = splitIntoSegments(parseConversationMessages(body), { pageTitle: title });
  expect(segs).toHaveLength(windowCount);
  await engine.putPage(slug, {
    type: 'conversation',
    title,
    compiled_truth: body,
    timeline: '',
    frontmatter: {},
  });
  const rows = await engine.executeRaw<{ body_storage: string }>(
    `SELECT body_storage FROM pages WHERE source_id = 'default' AND slug = $1`,
    [slug],
  );
  expect(rows[0]?.body_storage).toBe('inline');
}

async function seedPriorActiveFact(engine: BrainEngine, slug: string, fact: string): Promise<number> {
  const inserted = await engine.insertFacts(
    [{
      fact,
      kind: 'preference',
      entity_slug: null,
      source: PER_SEGMENT_SOURCE_PREFIX,
      source_session: 's1',
      source_markdown_slug: slug,
      row_num: 1,
      confidence: 0.9,
      visibility: 'world',
    }],
    { source_id: 'default' },
  );
  const id = Number(inserted.ids[0]);
  expect(await activeExtractorFacts(engine, slug)).toEqual([{ id, fact }]);
  return id;
}

async function activeExtractorFacts(engine: BrainEngine, slug: string): Promise<Array<{ id: number; fact: string }>> {
  const rows = await engine.executeRaw<{ id: number | string; fact: string }>(
    `SELECT id, fact FROM facts
      WHERE source_id = 'default'
        AND source_markdown_slug = $1
        AND source = $2
        AND expired_at IS NULL
      ORDER BY id`,
    [slug, PER_SEGMENT_SOURCE_PREFIX],
  );
  return rows.map(r => ({ id: Number(r.id), fact: r.fact }));
}

async function auditCounts(engine: BrainEngine, slug: string): Promise<{ terminal: number; nonExtractable: number }> {
  const rows = await engine.executeRaw<{ source: string; n: number | string }>(
    `SELECT source, COUNT(*)::int AS n FROM facts
      WHERE source_id = 'default'
        AND source_markdown_slug = $1
        AND source IN ($2, $3)
        AND expired_at IS NULL
      GROUP BY source`,
    [slug, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE],
  );
  const bySource = new Map(rows.map(r => [r.source, Number(r.n)]));
  return {
    terminal: bySource.get(TERMINAL_AUDIT_SOURCE) ?? 0,
    nonExtractable: bySource.get(NON_EXTRACTABLE_AUDIT_SOURCE) ?? 0,
  };
}

async function readConversationReceipt(engine: BrainEngine, slug: string): Promise<Record<string, unknown> | null> {
  const rows = await engine.executeRaw<{ input_truncated: unknown }>(
    `SELECT pes.input_truncated
       FROM page_extraction_state pes
       JOIN pages p ON p.id = pes.page_id
      WHERE p.source_id = 'default'
        AND p.slug = $1
        AND pes.pipeline = 'conversation_facts'`,
    [slug],
  );
  const raw = rows[0]?.input_truncated;
  if (raw == null) return null;
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
}

/**
 * Install a deterministic fake chat transport through the gateway seam.
 * Every call must be a real extractor prompt (never slot-tagging or parser
 * fallback); `decide` picks 'ok' (1 preference fact), 'empty' (valid
 * {"facts":[]}), or 'malformed' (invalid JSON triggering extract.ts's built-in
 * inline JSON retry).
 */
function installFakeExtractorTransport(
  decide: (slug: string, windowNum: number, isInlineRetry: boolean) => 'ok' | 'empty' | 'malformed' | 'rate_limited',
): { calls: RecordedCall[]; reset: () => void; countFor: (slug: string) => number } {
  const calls: RecordedCall[] = [];
  __setChatTransportForTests(async (opts: ChatOpts): Promise<ChatResult> => {
    const sys = String(opts.system ?? '');
    expect(sys).not.toBe(SLOT_TAG_SYSTEM);
    expect(sys).not.toContain('You parse messages out of a chat-log body');
    const text = promptTextOf(opts);
    const match = MARKER_RE.exec(text);
    if (!match) throw new Error(`Unexpected extractor prompt without window marker: ${text.slice(0, 120)}`);
    const slug = match[1]!;
    const windowNum = Number(match[2]!);
    const isInlineRetry = sys.includes('The previous attempt returned invalid JSON');
    calls.push({ slug, windowNum, isInlineRetry });

    await duringModelCall?.(windowNum);
    const mode = decide(slug, windowNum, isInlineRetry);
    if (mode === 'rate_limited') throw Object.assign(new Error('rate limited'), { statusCode: 429 });
    if (mode === 'malformed') return makeChatResult('not valid json {{{');
    if (mode === 'empty') return makeChatResult(JSON.stringify({ facts: [] }));
    return makeChatResult(
      JSON.stringify({
        facts: [
          {
            fact: `Alice Example prefers schedule option ${windowNum} for ${slug}`,
            kind: 'preference',
            entity: null,
            confidence: 0.9,
            notability: 'high',
          },
        ],
      }),
    );
  });
  return {
    calls,
    reset: () => { calls.length = 0; },
    countFor: (slug: string) => calls.filter(c => c.slug === slug).length,
  };
}

export function defineWholePageRetryBoundCases(opts: { getEngine: () => BrainEngine; databaseUrl?: () => string }): void {
  beforeAll(async () => {
    const engine = opts.getEngine();
    const dims = (await resolveActiveEmbeddingColumnFromEngine(engine)).dimensions;
    configureGateway({
      chat_model: TEST_MODEL,
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: dims,
      env: {},
    });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
      embeddings: values.map(() => Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0))),
      usage: { tokens: values.length },
    })) as never);
  }, 60_000);

  afterAll(() => {
    __setChatTransportForTests(null);
    __setEmbedTransportForTests(null);
    resetGateway();
  });

  beforeEach(async () => {
    const engine = opts.getEngine();
    __setChatTransportForTests(null);
    await engine.executeRaw(`DELETE FROM facts WHERE source_id = 'default' AND source_markdown_slug LIKE $1`, [`${TEST_SLUG_PREFIX}%`]);
    await engine.executeRaw(
      `DELETE FROM page_extraction_state
        WHERE page_id IN (SELECT id FROM pages WHERE source_id = 'default' AND slug LIKE $1)`,
      [`${TEST_SLUG_PREFIX}%`],
    );
    await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'extract-conversation-facts'`);
    await engine.executeRaw(`DELETE FROM extract_rollup_7d`);
    await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'default' AND slug LIKE $1`, [`${TEST_SLUG_PREFIX}%`]);
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('facts.extraction_model', TEST_MODEL);
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    await engine.setConfig('facts.agent_noise_scrubber', 'off');
  });

  afterEach(() => {
    __setChatTransportForTests(null);
  });

  test('unchanged sidecar pauses, an actual parser-input edit resets the budget', async () => {
    const engine = opts.getEngine();
    const root = mkdtempSync(join(tmpdir(), 'retry-sidecar-'));
    const slug = `${TEST_SLUG_PREFIX}sidecar`;
    try {
      await engine.setConfig('sync.repo_path', root);
      await engine.putPage(slug, { type: 'conversation', title: 'Example', compiled_truth: 'Summary', timeline: '',
        frontmatter: { raw_transcript: 'transcript.txt' } });
      const path = join(root, 'transcript.txt');
      writeFileSync(path, buildWindowedTranscript(slug, 2));
      const spy = installFakeExtractorTransport(() => 'malformed');
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0 });
      for (let i = 0; i < 3; i++) await run();
      spy.reset();
      expect((await run()).pages_skipped_retry_paused).toBe(1);
      expect(spy.calls).toHaveLength(0);
      writeFileSync(path, buildWindowedTranscript(slug, 3));
      expect((await run()).pages_failed).toBe(1);
      expect(spy.calls).toHaveLength(2);
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_pending', attempts: 1 });
    } finally {
      await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('all declines, item refusals and nonterminal stops pause separately', async () => {
    const engine = opts.getEngine();
    for (const reason of ['refusal', 'provider_error', 'non_terminal_stop']) {
      const slug = `${TEST_SLUG_PREFIX}${reason}`;
      await seedConversationPage(engine, slug, 'Example', 1);
      let calls = 0;
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, extractor: async () => {
        calls++;
        throw Object.assign(new Error('synthetic opaque response', { cause: { status: 413 } }), { extractionReason: reason });
      } });
      for (let i = 0; i < 3; i++) {
        const result = await run();
        expect(result.pages_failed).toBe(1);
      }
      const expected = reason === 'refusal' ? 'all_windows_declined' : reason === 'provider_error' ? 'provider_item_refusal' : reason;
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_paused', last_error_code: expected });
      calls = 0;
      expect((await run()).pages_skipped_retry_paused).toBe(1);
      expect(calls).toBe(0);
    }
  });

  test('corrupt state blocks automated calls; only an explicit single-page repair replaces it', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}corrupt`;
    await seedConversationPage(engine, slug, 'Example', 1);
    await engine.executeRaw(`INSERT INTO page_extraction_state (page_id,pipeline,pipeline_version,input_truncated)
      SELECT id,'conversation_facts',1,'{"kind":"extraction_retry_paused"}'::jsonb FROM pages WHERE slug=$1`, [slug]);
    const spy = installFakeExtractorTransport(() => 'empty');
    const run = (extra: Partial<ExtractConversationFactsCoreOpts>) => runCore(engine, { sourceId: 'default', slug, sleepMs: 0, noEmbed: true, ...extra });
    await expect(run({})).rejects.toMatchObject({ envelope: { code: 'extraction_receipt_corrupt' } });
    await expect(run({ force: true })).rejects.toMatchObject({ envelope: { code: 'extraction_receipt_corrupt' } });
    await expect(run({ retryPaused: true, dryRun: true })).rejects.toMatchObject({
      code: 'extraction_retry_paused', detail: 'extraction_receipt_corrupt', fix: { ask_user: true, consent: ['paid'] },
    });
    expect(spy.calls).toHaveLength(0);
    expect((await run({ retryPaused: true })).pages_processed).toBe(1);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
    expect(spy.calls).toHaveLength(1);
  });

  test('CLI and background repair only paused targets; twelve pauses do not starve the next limited run', async () => {
    const engine = opts.getEngine();
    const slugs = Array.from({ length: 12 }, (_, i) => `${TEST_SLUG_PREFIX}batch-${i}`);
    for (const slug of slugs) await seedConversationPage(engine, slug, slug, 1);
    const run = (limit?: number) => runCore(engine, { sourceId: 'default', types: ['conversation'], limit, noEmbed: true, sleepMs: 0 });
    await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
    let fail = true;
    const spy = installFakeExtractorTransport(() => fail ? 'malformed' : 'empty');
    for (let i = 0; i < 3; i++) expect((await run()).pages_failed).toBe(12);
    expect(await computeConversationFactsBacklogCheck(engine)).toMatchObject({ status: 'ok', details: { backlog: 0, retry_paused: 12 } });
    fail = false;
    spy.reset();
    const slug = slugs[0]!;
    const argv = ['--source-id', 'default', '--slug', slug, '--sleep', '0', '--json'];
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit:${code}`); }) as never);
    try {
      expect(parseArgs(['--retry-paused', '--force']).error).toContain('either');
      expect(exitCodeForCode('extraction_retry_paused')).toBe(3);
      await expect(runExtractConversationFacts(engine, argv)).rejects.toMatchObject({ code: 'extraction_retry_paused',
        fix: { ask_user: true, consent: ['paid'], preview_argv: ['gbrain', 'extract-conversation-facts', '--source-id', 'default', '--slug', slug, '--retry-paused', '--dry-run', '--json'] } });
      await runExtractConversationFacts(engine, [...argv, '--retry-paused', '--dry-run']);
      const preview = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      expect(preview.next.paused[0]).toMatchObject({ action: 'would_bypass_retry_pause', fix: { consent: [] } });
      expect(spy.calls).toHaveLength(0);
    } finally {
      exit.mockRestore();
      log.mockRestore();
    }
    const healthy = `${TEST_SLUG_PREFIX}z-healthy`;
    await seedConversationPage(engine, healthy, 'Healthy page', 1);
    const handler = makeExtractConversationFactsHandler(engine);
    await handler({ id: 1, name: 'extract-conversation-facts', data: { sourceId: 'default', slugs: [slug, healthy], retryPaused: true, sleepMs: 0 },
      attempts_made: 0, idempotency_key: null, signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
      updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [] });
    expect(spy.countFor(slug)).toBe(1);
    expect(spy.countFor(healthy)).toBe(0);
    expect((await run(1)).pages_processed).toBe(1);
    expect(spy.countFor(healthy)).toBe(1);
    expect(spy.calls).toHaveLength(2);
  }, 60_000);

  test('failed receipt reads block paid work; failed writes retain the original error without announcing a pause', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}storage`;
    await seedConversationPage(engine, slug, 'Storage', 1);
    const spy = installFakeExtractorTransport(() => 'malformed');
    const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0 });
    await run();
    await run();
    const prior = await readConversationReceipt(engine, slug);
    const raw = engine.executeRaw.bind(engine);
    let fault = 'read';
    const sql = spyOn(engine, 'executeRaw').mockImplementation(async (query, params, options) => {
      if (fault === 'read' && query.includes('input_truncated::text AS receipt')) throw new Error('read refused');
      if (fault === 'write' && query.includes('INSERT INTO page_extraction_state')) throw new Error('write refused');
      return raw(query, params, options);
    });
    try {
      spy.reset();
      await expect(run()).rejects.toMatchObject({ envelope: { code: 'extraction_receipt_unreadable' } });
      expect(spy.calls).toHaveLength(0);
      fault = 'write';
      const failed = await run();
      expect(failed.failed_pages[0]?.error).toContain('malformed_output');
      expect(failed.pages_retry_paused ?? 0).toBe(0);
      expect(await readConversationReceipt(engine, slug)).toEqual(prior);
    } finally {
      sql.mockRestore();
    }
    expect((await run()).pages_retry_paused).toBe(1);
  });

  test('an edited input or a lost lease cannot write the third failure', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}fenced`;
    await seedConversationPage(engine, slug, 'Lease', 1);
    const lease = new AbortController();
    const real = locks.withRefreshingLock;
    const lock = spyOn(locks, 'withRefreshingLock').mockImplementation((db, id, work, options) =>
      real(db, id, (signal, handle) => work(AbortSignal.any([signal, lease.signal]), handle), options));
    try {
      let action: 'none' | 'lease' | 'edit' = 'none';
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0,
        extractor: async () => {
          if (action === 'lease') lease.abort(new locks.LockStolenError(slug));
          if (action === 'edit') await seedConversationPage(engine, slug, 'New version', 2);
          throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
        } });
      await run();
      await run();
      const pending = await readConversationReceipt(engine, slug);
      expect(pending).toMatchObject({ attempts: 2 });
      action = 'lease';
      await run();
      expect(await readConversationReceipt(engine, slug)).toEqual(pending);
      lock.mockRestore();
      action = 'edit';
      await run();
      expect(await readConversationReceipt(engine, slug)).toEqual(pending);
      action = 'none';
      await run();
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ attempts: 1 });
    } finally { lock.mockRestore(); }
  });

  test('a page finished with --segment-limit after a failure is complete and is not paid for again', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}limited`;
    await seedConversationPage(engine, slug, 'Limited', 3);
    let bad: number | null = 2;
    const spy = installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
    const run = (segmentLimit?: number) => runCore(engine, { sourceId: 'default', slugs: [slug], segmentLimit, noEmbed: true, sleepMs: 0 });
    await run();
    expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_pending', attempts: 1 });
    bad = null;
    spy.reset();
    await run(5);
    await run(5);
    expect(spy.calls.map(c => c.windowNum)).toEqual([2, 3]);
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
    expect(await readConversationReceipt(engine, slug)).toBeNull();
    expect((await run()).pages_skipped_completed).toBe(1);
    expect(spy.calls).toHaveLength(2);
  });

  test('clearing a pause keeps the coverage columns that share its row', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}coverage`;
    await seedConversationPage(engine, slug, 'Coverage', 1);
    let mode: 'malformed' | 'ok' = 'malformed';
    installFakeExtractorTransport(() => mode);
    const run = (retryPaused = false) => runCore(engine, { sourceId: 'default', slugs: [slug], retryPaused, noEmbed: true, sleepMs: 0 });
    for (let i = 0; i < 3; i++) await run();
    await engine.executeRaw(`UPDATE page_extraction_state SET failure_budget_spent = 7 WHERE pipeline = 'conversation_facts'
      AND page_id = (SELECT id FROM pages WHERE slug = $1)`, [slug]);
    mode = 'ok';
    expect((await run(true)).pages_processed).toBe(1);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
    const [row] = await engine.executeRaw<{ spent: number }>(`SELECT s.failure_budget_spent AS spent FROM page_extraction_state s
      JOIN pages p ON p.id = s.page_id WHERE p.slug = $1 AND s.pipeline = 'conversation_facts'`, [slug]);
    expect(row).toMatchObject({ spent: 7 });
  });

  test('the command prints each paused page with the command that tries again', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}printed`;
    await seedConversationPage(engine, slug, 'Printed', 2);
    installFakeExtractorTransport((_, n) => n === 2 ? 'malformed' : 'ok');
    const argv = ['--source-id', 'default', '--types', 'conversation', '--sleep', '0'];
    for (let i = 0; i < 2; i++) await runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0 });
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit:${code}`); }) as never);
    try {
      for (const counts of ['1 page(s) newly paused, 0 paused page(s) skipped', '0 page(s) newly paused, 1 paused page(s) skipped']) {
        log.mockClear();
        await runExtractConversationFacts(engine, argv).catch(e => { if (!String(e).includes('exit:')) throw e; });
        const text = log.mock.calls.map(c => String(c[0])).join('\n');
        expect(text).toContain(counts);
        expect(text).toContain(`section 2 failed 3 times (malformed_output); 1 of 2 sections saved, 1 left. Try again (may cost money): gbrain extract-conversation-facts --source-id default --slug ${slug} --retry-paused`);
      }
    } finally { exit.mockRestore(); error.mockRestore(); log.mockRestore(); }
  });

  test('a tail receipt survives an unsuccessful repair and replaces the pause on commit', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}tail`;
    await seedConversationPage(engine, slug, 'Tail', 1);
    const real = body.readConversationInput;
    const read = spyOn(body, 'readConversationInput').mockImplementation(async (...args) => ({
      ...await real(...args), window: { totalBytes: 32 * 1024 * 1024, fallbackDate: null },
    }));
    try {
      let failure = 'malformed_output';
      let calls = 0;
      const run = (retryPaused = false) => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, retryPaused,
        extractor: async () => {
          calls++;
          if (failure) throw Object.assign(new Error('synthetic'), { extractionReason: failure });
          return [];
        } });
      await run();
      await run();
      await run();
      const held = await readConversationReceipt(engine, slug);
      expect(held).toMatchObject({ kind: 'extraction_retry_paused', preserved_tail_receipt: { kind: 'tail_window' } });
      failure = 'provider_error';
      await run(true);
      expect(await readConversationReceipt(engine, slug)).toEqual(held);
      expect((await run()).pages_skipped_retry_paused).toBe(1);
      expect(calls).toBe(4);
      failure = '';
      await run(true);
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'tail_window' });
    } finally { read.mockRestore(); }
  });

  for (const explicit of [false, true]) test(`one remaining admission pays for one healthy page beside ten pauses (explicit: ${explicit})`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const slugs = Array.from({ length: 11 }, (_, i) => `${TEST_SLUG_PREFIX}room-${i}`);
      for (const slug of slugs) await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
        content: `---\ntitle: Example\ntype: conversation\n---\n\n${buildWindowedTranscript(slug, 1)}\n` } });
      await disposePersistenceConsumer(engine);
      let calls = 0;
      const run = (targets?: string[]) => runCore(engine, { sourceId: 'default', slugs: targets, sleepMs: 0, noEmbed: true,
        overrideDisabled: true, extractor: async () => {
          if (++calls <= 30) throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
          return [];
        } });
      for (let i = 0; i < 3; i++) expect((await run(slugs.slice(0, 10))).pages_failed).toBe(10);
      const [usage] = await engine.executeRaw<{ used: number }>("SELECT COALESCE(max(lifetime_ids),0)::int AS used FROM persistence_counters WHERE key LIKE 'principal:local_cli:%'");
      const limit = Math.ceil((usage!.used + 1) / 0.8);
      expect(Math.floor(limit * 0.8) - usage!.used).toBe(1);
      await engine.setConfig('persistence.limits.principal_lifetime_ids', String(limit));
      expect(await run(explicit ? slugs : undefined)).toMatchObject({ pages_processed: 1, pages_skipped_retry_paused: 10 });
      expect(calls).toBe(31);
    }, { databaseUrl: opts.databaseUrl?.() });
  }, 120_000);

  for (const scenario of ['unstamped', 'stamped', 'failed', 'skipped', 'delayed']) test(`pending managed retry at zero headroom: ${scenario}`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const slug = `${TEST_SLUG_PREFIX}pending`;
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
        content: `---\ntitle: Example\ntype: conversation\n---\n\n${buildWindowedTranscript(slug, 1)}\n` } });
      await disposePersistenceConsumer(engine);
      let calls = 0;
      const run = (retryPaused = false) => runCore(engine, { sourceId: 'default', slugs: [slug], retryPaused,
        sleepMs: 0, noEmbed: true, overrideDisabled: true, extractor: async () => {
          if (++calls <= 3) throw Object.assign(new Error('invalid output'), { extractionReason: 'malformed_output' });
          return [];
        } });
      await run();
      await run();
      expect((await run()).pages_retry_paused).toBe(1);
      await engine.setConfig('persistence.limits.principal_outstanding', '2');
      const restore = __setMaintenanceWriteWaitForTests(300);
      let release!: () => void;
      const stalled = new Promise<void>(resolve => { release = resolve; });
      const currentVersion = extraction.currentConversationVersionToken;
      const version = spyOn(extraction, 'currentConversationVersionToken').mockImplementation(async (db, page) =>
        scenario === 'skipped' ? 'page-changed-before-publication' : currentVersion(db, page));
      installFaultHook(async point => {
        if (point !== 'consumer:prepared') return;
        await stalled;
        if (scenario === 'failed') throw Object.assign(new Error('test failed request'), { code: 'revision_conflict' });
      });
      try {
        expect((await run(true)).pages_pending).toBe(1);
        const held = await readConversationReceipt(engine, slug);
        expect(held?.pending_request_id).toBeString();
        if (scenario === 'unstamped') await engine.executeRaw(`UPDATE page_extraction_state SET input_truncated = input_truncated - 'pending_request_id' WHERE pipeline='conversation_facts'`);
        expect((await run()).pages_pending).toBe(1);
        __setMaintenanceWriteWaitForTests(20_000);
        const change = async () => {
          await new Promise(resolve => setTimeout(resolve, 300));
          if (scenario === 'delayed') await engine.executeRaw(`UPDATE page_extraction_state SET input_truncated =
            (input_truncated - 'pending_request_id') || '{"revision":99}'::jsonb WHERE pipeline='conversation_facts'`);
          release();
        };
        const [result] = await Promise.all([run(), change()]);
        if (scenario === 'failed' || scenario === 'skipped') {
          expect(result.pages_failed).toBe(1);
          const retry = await readConversationReceipt(engine, slug);
          expect(retry).toMatchObject({ kind: 'extraction_retry_paused' });
          expect(retry?.pending_request_id).toBeUndefined();
          expect((await run()).pages_skipped_retry_paused).toBe(1);
        } else if (scenario === 'delayed') {
          expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_paused', revision: 99 });
        } else {
          expect(result.pages_processed).toBe(1);
          expect(await readConversationReceipt(engine, slug)).toBeNull();
        }
        expect(calls).toBe(4);
      } finally {
        release();
        version.mockRestore();
        restore();
        installFaultHook(undefined);
      }
    }, { databaseUrl: opts.databaseUrl?.() });
  }, 90_000);

  for (const withPrior of [false, true]) test(`a --since retry of a paused page neither pays nor discards the sections a full run saved (prior facts: ${withPrior})`, async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}since`;
    await seedConversationPage(engine, slug, 'Since', 10);
    if (withPrior) await seedPriorActiveFact(engine, slug, 'An earlier fact');
    let bad: number | null = 10;
    const spy = installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
    const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0, ...extra });
    for (let i = 0; i < 3; i++) await run();
    const paused = await readConversationReceipt(engine, slug);
    expect(paused).toMatchObject({ kind: 'extraction_retry_paused' });
    bad = null;
    spy.reset();
    const preview = await run({ retryPaused: true, dryRun: true });
    expect(preview).toMatchObject({ segments_processed: 1, retry_paused_pages: [{ action: 'would_bypass_retry_pause' }] });
    expect(preview.pages_skipped_retry_paused ?? 0).toBe(0);
    expect(await run({ dryRun: true })).toMatchObject({ segments_processed: 0, pages_skipped_retry_paused: 1 });
    expect(spy.calls).toHaveLength(0);
    for (const dryRun of [true, false]) {
      expect(await run({ retryPaused: true, sinceIso: '2026-04-09T12:00:00Z', dryRun })).toMatchObject({ pages_skipped_since: 1, pages_failed: 0, segments_processed: 0 });
    }
    expect(spy.calls).toHaveLength(0);
    expect(await readConversationReceipt(engine, slug)).toEqual(paused);
    expect((await run({ retryPaused: true })).pages_processed).toBe(1);
    expect(spy.calls.map(c => c.windowNum)).toEqual([10]);
    expect((await activeExtractorFacts(engine, slug)).map(f => f.fact).sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `Alice Example prefers schedule option ${i + 1} for ${slug}`).sort());
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
  });

  test('a --since retry on a managed brain neither pays nor discards the sections a cost cap saved', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const slug = `${TEST_SLUG_PREFIX}managed-since`;
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
        content: `---\ntitle: Example\ntype: conversation\n---\n\n${buildWindowedTranscript(slug, 4)}\n` } });
      await disposePersistenceConsumer(engine);
      let third: 'cap' | 'bad' | 'ok' = 'cap';
      const seen: number[] = [];
      const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug],
        sleepMs: 0, noEmbed: true, overrideDisabled: true, extractor: async (input) => {
          const n = Number(MARKER_RE.exec(input.turnText)![2]);
          seen.push(n);
          if (n === 3 && third === 'cap') throw new BudgetExhausted('cap', { reason: 'cost', spent: 1, cap: 1 });
          if (n === 3 && third === 'bad') throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
          return [];
        }, ...extra });
      await run();
      third = 'bad';
      for (let i = 0; i < 3; i++) await run();
      expect(seen.splice(0)).toEqual([1, 2, 3, 3, 3, 3]);
      third = 'ok';
      expect((await run({ retryPaused: true, sinceIso: '2026-04-03T12:00:00Z' })).pages_skipped_since).toBe(1);
      expect(seen).toEqual([]);
      expect((await run({ retryPaused: true })).pages_processed).toBe(1);
      expect(seen).toEqual([3, 4]);
    }, { databaseUrl: opts.databaseUrl?.() });
  }, 90_000);

  for (const gone of ['compacted', 'missing']) test(`a paused page whose stamped request is ${gone} can still be retried`, async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const slug = `${TEST_SLUG_PREFIX}${gone}`;
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
        content: `---\ntitle: Example\ntype: conversation\n---\n\n${buildWindowedTranscript(slug, 1)}\n` } });
      await disposePersistenceConsumer(engine);
      let calls = 0;
      const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug],
        sleepMs: 0, noEmbed: true, overrideDisabled: true, extractor: async () => {
          if (++calls <= 3) throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
          return [];
        }, ...extra });
      for (let i = 0; i < 3; i++) await run();
      let id: string = crypto.randomUUID();
      if (gone === 'compacted') {
        id = await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          const [row] = await tx.executeRaw<{ id: string }>("UPDATE persistence_requests SET intent=NULL, compacted=true WHERE state='committed' RETURNING id::text AS id");
          return row!.id;
        });
      }
      await engine.executeRaw(`UPDATE page_extraction_state SET input_truncated = input_truncated || jsonb_build_object('pending_request_id', $1::text)
        WHERE pipeline='conversation_facts'`, [id]);
      expect(await run()).toMatchObject({ pages_failed: 0, pages_skipped_retry_paused: 1 });
      expect((await readConversationReceipt(engine, slug))?.pending_request_id).toBeUndefined();
      expect(calls).toBe(3);
      expect((await run({ retryPaused: true })).pages_processed).toBe(1);
      expect(calls).toBe(4);
      expect(await readConversationReceipt(engine, slug)).toBeNull();
    }, { databaseUrl: opts.databaseUrl?.() });
  }, 90_000);

  test('one corrupt receipt stops neither the healthy pages beside it nor the doctor checks', async () => {
    const engine = opts.getEngine();
    const corrupt = `${TEST_SLUG_PREFIX}a-corrupt`;
    const healthy = `${TEST_SLUG_PREFIX}b-healthy`;
    for (const slug of [corrupt, healthy]) await seedConversationPage(engine, slug, 'Example', 1);
    await engine.executeRaw(`INSERT INTO page_extraction_state (page_id,pipeline,pipeline_version,input_truncated)
      SELECT id,'conversation_facts',1,'{"kind":"extraction_retry_paused"}'::jsonb FROM pages WHERE slug=$1`, [corrupt]);
    await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
    const spy = installFakeExtractorTransport(() => 'ok');
    const result = await runCore(engine, { sourceId: 'default', types: ['conversation'], noEmbed: true, sleepMs: 0 });
    expect(result).toMatchObject({ pages_processed: 1, pages_failed: 1, failed_pages: [{ slug: corrupt }] });
    expect(spy.countFor(corrupt)).toBe(0);
    expect(spy.countFor(healthy)).toBe(1);
    const checks = await extractionInputTruncatedEntry.run({ engine } as DoctorContext);
    const check = (Array.isArray(checks) ? checks : []).find(c => c.name === 'extraction_input_truncated');
    expect(check).toMatchObject({ details: { groups: [{ kind: 'extraction_retry_paused', pages: 1 }] } });
    expect(await computeConversationFactsBacklogCheck(engine)).toMatchObject({ status: 'ok', details: { backlog: 0, completed: 1, retry_paused: 1 } });
  });

  for (const sidecar of [false, true]) test(`doctor shows a pause on a page whose earlier outcome was reopened by a scrubber change (sidecar: ${sidecar})`, async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}reopened`;
    const root = mkdtempSync(join(tmpdir(), 'retry-reopened-'));
    if (sidecar) {
      writeFileSync(join(root, 'transcript.txt'), buildWindowedTranscript(slug, 1));
      await engine.setConfig('sync.repo_path', root);
      await engine.putPage(slug, { type: 'conversation', title: 'Reopened', compiled_truth: 'Summary', timeline: '', frontmatter: { raw_transcript: 'transcript.txt' } });
    } else await seedConversationPage(engine, slug, 'Reopened', 1);
    try {
      let mode: 'ok' | 'malformed' = 'ok';
      installFakeExtractorTransport(() => mode);
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0 });
      await run();
      await engine.executeRaw(`UPDATE facts SET context = COALESCE(context, '') || ' noise_skipped_windows=1' WHERE source_markdown_slug = $1 AND source = $2`, [slug, TERMINAL_AUDIT_SOURCE]);
      mode = 'malformed';
      for (let i = 0; i < 3; i++) await run();
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_paused' });
      await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
      const checks = await extractionInputTruncatedEntry.run({ engine } as DoctorContext);
      const check = (Array.isArray(checks) ? checks : []).find(c => c.name === 'extraction_input_truncated');
      expect(check).toMatchObject({ details: { groups: [{ kind: 'extraction_retry_paused', pages: 1 }] } });
      expect(await computeConversationFactsBacklogCheck(engine)).toMatchObject({ details: { backlog: 0, completed: 0, retry_paused: 1 } });
    } finally {
      await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('failed --force reruns of a complete page do not pause it', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}forced`;
    await seedConversationPage(engine, slug, 'Forced', 1);
    let mode: 'ok' | 'malformed' = 'ok';
    installFakeExtractorTransport(() => mode);
    const run = (force = false) => runCore(engine, { sourceId: 'default', slugs: [slug], force, noEmbed: true, sleepMs: 0 });
    await run();
    mode = 'malformed';
    for (let i = 0; i < 4; i++) {
      const result = await run(true);
      expect(result.pages_failed).toBe(1);
      expect(result.pages_retry_paused ?? 0).toBe(0);
    }
    expect(await readConversationReceipt(engine, slug)).toBeNull();
    expect((await run()).pages_skipped_completed).toBe(1);
  });

  test('a --since run that would skip saved sections never pays for the fallback parser first', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}since-parser`;
    await engine.putPage(slug, { type: 'conversation', title: 'Novel format', timeline: '', frontmatter: {},
      compiled_truth: Array.from({ length: 4 }, (_, i) => `April ${i + 1} // ALICE // section ${i + 1}\nApril ${i + 1} // BOB // agreed`).join('\n') });
    let parses = 0;
    __setChatTransportForTests(async (): Promise<ChatResult> => {
      parses++;
      return makeChatResult(JSON.stringify(Array.from({ length: 4 }, (_, i) => [
        { speaker: 'Alice Example', timestamp: `2026-04-0${i + 1}T09:00:00Z`, text: `[${slug}#W${i + 1}] Let us lock option ${i + 1}.` },
        { speaker: 'Bob Demo', timestamp: `2026-04-0${i + 1}T09:01:00Z`, text: `[${slug}#W${i + 1}] Agreed.` },
      ]).flat()));
    });
    let failure: Error | null = new BudgetExhausted('cap', { reason: 'cost', spent: 1, cap: 1 });
    const run = async (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => {
      _resetLlmCacheForTests();
      await engine.executeRaw('DELETE FROM conversation_parser_llm_cache');
      return withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, () => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0, extractor: async (input) => {
        if (failure && Number(MARKER_RE.exec(input.turnText)![2]) === 3) throw failure;
        return [];
      }, ...extra }));
    };
    try {
      await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
      await run();
      failure = Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
      await run();
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_pending' });
      expect(parses).toBeGreaterThan(0);
      parses = 0;
      failure = null;
      for (let i = 0; i < 2; i++) expect(await run({ sinceIso: '2026-04-03T12:00:00Z' })).toMatchObject({ pages_skipped_since: 1 });
      expect(parses).toBe(0);
      expect(await run()).toMatchObject({ pages_processed: 1, segments_processed: 2 });
    } finally { await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false'); }
  });

  test('a --since retry cut by a cost cap resumes from its own saved sections', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}since-cap`;
    await seedConversationPage(engine, slug, 'Since cap', 5);
    let failure: 'bad' | 'cap' | null = 'bad';
    const seen: number[] = [];
    const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug], noEmbed: true, sleepMs: 0,
      extractor: async (input) => {
        const n = Number(MARKER_RE.exec(input.turnText)![2]);
        seen.push(n);
        if (failure === 'bad' && n === 1) throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
        if (failure === 'cap' && n === 4) throw new BudgetExhausted('cap', { reason: 'cost', spent: 1, cap: 1 });
        return [];
      }, ...extra });
    for (let i = 0; i < 3; i++) await run();
    failure = 'cap';
    seen.length = 0;
    const since = { retryPaused: true, sinceIso: '2026-04-02T12:00:00Z' };
    await run(since);
    await run(since);
    expect(seen).toEqual([3, 4, 4]);
  });

  test('changing facts.default_visibility reopens only the pages it applies to', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}visibility`;
    const marked = `${slug}-private`;
    await seedConversationPage(engine, slug, 'Visibility', 1);
    await engine.putPage(marked, { type: 'conversation', title: 'Private', compiled_truth: buildWindowedTranscript(marked, 1), timeline: '', frontmatter: { visibility: 'private' } });
    let mode: 'ok' | 'malformed' = 'malformed';
    const spy = installFakeExtractorTransport(() => mode);
    const run = () => runCore(engine, { sourceId: 'default', slugs: [slug, marked], noEmbed: true, sleepMs: 0 });
    for (let i = 0; i < 3; i++) await run();
    expect((await run()).pages_skipped_retry_paused).toBe(2);
    mode = 'ok';
    spy.reset();
    try {
      await engine.setConfig('facts.default_visibility', 'world');
      expect(await run()).toMatchObject({ pages_processed: 1, pages_skipped_retry_paused: 1 });
      expect(spy.countFor(marked)).toBe(0);
    } finally { await engine.executeRaw("DELETE FROM config WHERE key = 'facts.default_visibility'"); }
  });

  test('a retry preview on a managed brain counts a paused page stored in segments', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      await engine.setConfig('pages.segmented_storage', 'on');
      const slug = `${TEST_SLUG_PREFIX}segmented`;
      const filler = 'Synthetic engineering milestone note for segmented storage promotion. '.repeat(520);
      const transcript = buildWindowedTranscript(slug, 4).split('\n').flatMap(line => Array.from({ length: 5 }, () => `${line} ${filler}`)).join('\n');
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
        content: `---\ntitle: Example\ntype: conversation\n---\n\n${transcript}\n` } });
      await disposePersistenceConsumer(engine);
      const [stored] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE slug = $1', [slug]);
      expect(stored?.body_storage).toBe('segmented');
      let calls = 0;
      const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug],
        sleepMs: 0, noEmbed: true, overrideDisabled: true, extractor: async () => {
          calls++;
          throw Object.assign(new Error('bad answer'), { extractionReason: 'malformed_output' });
        }, ...extra });
      for (let i = 0; i < 3; i++) await run();
      calls = 0;
      const preview = await run({ retryPaused: true, dryRun: true });
      expect(preview.retry_paused_pages).toMatchObject([{ action: 'would_bypass_retry_pause' }]);
      expect(preview.segments_processed).toBeGreaterThan(0);
      expect(await run({ dryRun: true })).toMatchObject({ pages_skipped_retry_paused: 1, segments_processed: 0 });
      expect(calls).toBe(0);
    }, { databaseUrl: opts.databaseUrl?.() });
  }, 90_000);

  test('doctor explains a pause without treating it as completion; changed settings put it back in the backlog', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}doctor`;
    await seedConversationPage(engine, slug, 'Doctor', 3);
    const spy = installFakeExtractorTransport((_, n) => n === 2 ? 'malformed' : 'ok');
    const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true });
    const doctor = async () => {
      const checks = await extractionInputTruncatedEntry.run({ engine } as DoctorContext);
      if (!Array.isArray(checks)) throw new Error('doctor stopped early');
      return checks.find(c => c.name === 'extraction_input_truncated')!;
    };
    await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
    await engine.setConfig('facts.extraction_max_tokens', '4000');
    try {
      await run();
      expect((await doctor()).status).toBe('ok');
      await run();
      await run();
      spy.reset();
      const sample = `default:${slug} malformed_output 3/3 window 2`;
      expect((await doctor())).toMatchObject({ status: 'warn', details: { groups: [
        { kind: 'extraction_retry_paused', samples: [sample], fix: { consent: [] } },
        { kind: 'unfinished_sections', sections_left: 2 },
      ] } });
      expect(await listExtractionInputReceipts(engine.executeRaw.bind(engine))).toMatchObject([{ samples: [sample] }]);
      expect((await computeConversationFactsBacklogCheck(engine)).details).toMatchObject({ backlog: 0, retry_paused: 1, completed: 0 });
      expect(await runIngestFacts(engine, { sourceId: 'default', slugs: [slug] })).toMatchObject({ pagesSkippedRetryPaused: 1 });
      const phase = await runPhaseConversationFactsBackfill(engine, { once: true });
      expect(phase.details).toMatchObject({ pages_skipped_retry_paused: 1 });
      await engine.setConfig('facts.extraction_max_tokens', '8000');
      expect((await doctor()).status).toBe('ok');
      expect((await computeConversationFactsBacklogCheck(engine)).details).toMatchObject({ backlog: 1, completed: 0 });
      expect(spy.calls).toHaveLength(0);
    } finally {
      await engine.setConfig('facts.extraction_max_tokens', '4000');
    }
  });

  test('a preview does not spend, and only an effective settings change reopens a pause', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}settings`;
    await seedConversationPage(engine, slug, 'Changing settings', 3);
    const spy = installFakeExtractorTransport((_, n) => n === 2 ? 'malformed' : 'ok');
    const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, {
      sourceId: 'default', slug, sleepMs: 0, noEmbed: true, ...extra,
    });
    await engine.setConfig('facts.extraction_max_tokens', '4000');
    try {
      for (let i = 0; i < 3; i++) await run({ slug: undefined, slugs: [slug] });
      const held = await readConversationReceipt(engine, slug);
      spy.reset();
      expect((await run({ dryRun: true })).retry_paused_pages?.[0]?.action).toBe('would_skip_retry_paused');
      expect((await run({ dryRun: true, retryPaused: true })).retry_paused_pages?.[0]?.action).toBe('would_bypass_retry_pause');
      await engine.setConfig('facts.extraction_max_tokens', '04000');
      expect((await run()).pages_skipped_retry_paused).toBe(1);
      expect(spy.calls).toHaveLength(0);
      expect(await readConversationReceipt(engine, slug)).toEqual(held);
      await engine.setConfig('facts.extraction_max_tokens', '8000');
      await run({ slug: undefined, slugs: [slug] });
      expect(spy.calls).toHaveLength(2);
      expect(await readConversationReceipt(engine, slug)).toMatchObject({ kind: 'extraction_retry_pending', attempts: 1 });
    } finally {
      await engine.setConfig('facts.extraction_max_tokens', '4000');
    }
  });

  test('a transient provider failure never counts, including on an explicit retry of a paused page', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}upstream`;
    await seedConversationPage(engine, slug, 'Transient provider', 3);
    let failure = 'provider_error';
    let calls = 0;
    const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, {
      sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true,
      extractor: async () => {
        calls++;
        if (failure) throw Object.assign(new Error('upstream 503'), { extractionReason: failure });
        return [];
      }, ...extra,
    });
    for (let i = 0; i < 4; i++) expect((await run()).pages_failed).toBe(1);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
    failure = 'truncated_output';
    await run();
    const pending = await readConversationReceipt(engine, slug);
    failure = '';
    await run({ sinceIso: '2025-01-01T00:00:00Z', force: true });
    expect(await readConversationReceipt(engine, slug)).toEqual(pending);
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 0, nonExtractable: 0 });
    failure = 'truncated_output';
    await run();
    expect((await run()).pages_retry_paused).toBe(1);
    const paused = await readConversationReceipt(engine, slug);
    failure = 'provider_error';
    calls = 0;
    expect((await run({ retryPaused: true })).pages_failed).toBe(1);
    expect((await run()).pages_skipped_retry_paused).toBe(1);
    expect(calls).toBe(1);
    expect(await readConversationReceipt(engine, slug)).toEqual(paused);
  });

  test('3w/W2 malformed bounds calls to [3,2,2,0,0], preserves prior facts with 0 terminal/partial rows, then retryPaused recovers without rebilling healthy siblings', async () => {
    const engine = opts.getEngine();
    const poisoned = `${TEST_SLUG_PREFIX}3w-w2`;
    const healthyDone = `${TEST_SLUG_PREFIX}3w-healthy-done`;
    const healthyUnpaused = `${TEST_SLUG_PREFIX}3w-healthy-unpaused`;
    const priorText = 'Alice Example previously preferred Friday morning reviews (prior 3w fact)';

    await seedConversationPage(engine, healthyDone, 'Healthy Sibling Done 3w', 1);
    const seedTransport = installFakeExtractorTransport(() => 'ok');
    const seededDone = await runCore(engine, { sourceId: 'default', slugs: [healthyDone], sleepMs: 0, noEmbed: true });
    expect(seededDone.pages_processed).toBe(1);
    expect(seedTransport.countFor(healthyDone)).toBe(1);
    const doneFactsBefore = await activeExtractorFacts(engine, healthyDone);
    expect(doneFactsBefore).toHaveLength(1);

    await seedConversationPage(engine, poisoned, 'Poisoned 3w W2', 3);
    const priorId = await seedPriorActiveFact(engine, poisoned, priorText);

    let failW2 = true;
    const spy = installFakeExtractorTransport((slug, windowNum) =>
      slug === poisoned && windowNum === 2 && failW2 ? 'malformed' : 'ok',
    );

    const poisonedCallsPerRun: number[] = [];
    const doneSiblingCallsPerRun: number[] = [];
    const runResults: ExtractConversationFactsResult[] = [];

    for (let run = 0; run < 5; run++) {
      spy.reset();
      const res = await runCore(engine, {
        sourceId: 'default',
        types: ['conversation'],
        sleepMs: 0,
        noEmbed: true,
      });
      poisonedCallsPerRun.push(spy.countFor(poisoned));
      doneSiblingCallsPerRun.push(spy.countFor(healthyDone));
      runResults.push(res);
    }

    expect(poisonedCallsPerRun).toEqual([3, 2, 2, 0, 0]);
    expect(doneSiblingCallsPerRun).toEqual([0, 0, 0, 0, 0]);
    expect(runResults.map(r => r.pages_failed)).toEqual([1, 1, 1, 0, 0]);
    expect(runResults.map(r => r.pages_processed)).toEqual([0, 0, 0, 0, 0]);
    expect(runResults.map(r => r.facts_inserted)).toEqual([0, 0, 0, 0, 0]);
    expect(runResults[2]?.pages_retry_paused).toBe(1);
    expect(runResults[3]?.pages_skipped_retry_paused).toBe(1);
    expect(runResults[4]?.pages_skipped_retry_paused).toBe(1);
    expect(runResults[3]?.pages_skipped).toBe(0);
    expect(runResults[4]?.pages_skipped).toBe(0);
    expect(runResults[3]?.retry_paused_pages?.find(p => p.slug === poisoned)).toMatchObject({
      source_id: 'default',
      slug: poisoned,
      attempts: 3,
      limit: 3,
      last_error_code: 'malformed_output',
    });

    expect(await auditCounts(engine, poisoned)).toEqual({ terminal: 0, nonExtractable: 0 });
    expect(await activeExtractorFacts(engine, poisoned)).toEqual([{ id: priorId, fact: priorText }]);
    expect(await readConversationReceipt(engine, poisoned)).toMatchObject({
      kind: 'extraction_retry_paused',
      pipeline: 'conversation_facts',
      attempts: 3,
      limit: 3,
      last_error_code: 'malformed_output',
    });

    // Targeted recovery with retryPaused: true heals only the paused page and bills 0 calls on completed & unpaused siblings.
    await seedConversationPage(engine, healthyUnpaused, 'Healthy Sibling Unpaused 3w', 1);
    failW2 = false;
    spy.reset();
    const recovered = await runCore(engine, {
      sourceId: 'default',
      types: ['conversation'],
      retryPaused: true,
      sleepMs: 0,
      noEmbed: true,
    });

    expect({
      poisonedCalls: spy.countFor(poisoned),
      completedSiblingCalls: spy.countFor(healthyDone),
      unpausedSiblingCalls: spy.countFor(healthyUnpaused),
      processed: recovered.pages_processed,
      failed: recovered.pages_failed,
    }).toEqual({
      poisonedCalls: 2,
      completedSiblingCalls: 0,
      unpausedSiblingCalls: 0,
      processed: 1,
      failed: 0,
    });
    expect(await auditCounts(engine, poisoned)).toEqual({ terminal: 1, nonExtractable: 0 });
    const recoveredFacts = await activeExtractorFacts(engine, poisoned);
    expect(recoveredFacts).toHaveLength(3);
    expect(recoveredFacts.some(f => f.id === priorId)).toBe(false);
    expect(await readConversationReceipt(engine, poisoned)).toBeNull();
    expect(await activeExtractorFacts(engine, healthyDone)).toEqual(doneFactsBefore);
    expect(await activeExtractorFacts(engine, healthyUnpaused)).toEqual([]);
    expect(await auditCounts(engine, healthyUnpaused)).toEqual({ terminal: 0, nonExtractable: 0 });
  });

  test('10w/W10 malformed bounds calls to [11,2,2,0,0], preserves prior facts with 0 terminal/partial rows, then retryPaused recovers without rebilling healthy siblings', async () => {
    const engine = opts.getEngine();
    const poisoned = `${TEST_SLUG_PREFIX}10w-w10`;
    const healthyDone = `${TEST_SLUG_PREFIX}10w-healthy-done`;
    const healthyUnpaused = `${TEST_SLUG_PREFIX}10w-healthy-unpaused`;
    const priorText = 'Bob Demo previously preferred Tuesday afternoon standups (prior 10w fact)';

    await seedConversationPage(engine, healthyDone, 'Healthy Sibling Done 10w', 1);
    installFakeExtractorTransport(() => 'ok');
    const seededDone = await runCore(engine, { sourceId: 'default', slugs: [healthyDone], sleepMs: 0, noEmbed: true });
    expect(seededDone.pages_processed).toBe(1);
    const doneFactsBefore = await activeExtractorFacts(engine, healthyDone);
    expect(doneFactsBefore).toHaveLength(1);

    await seedConversationPage(engine, poisoned, 'Poisoned 10w W10', 10);
    const priorId = await seedPriorActiveFact(engine, poisoned, priorText);

    let failW10 = true;
    const spy = installFakeExtractorTransport((slug, windowNum) =>
      slug === poisoned && windowNum === 10 && failW10 ? 'malformed' : 'ok',
    );

    const poisonedCallsPerRun: number[] = [];
    const doneSiblingCallsPerRun: number[] = [];
    const runResults: ExtractConversationFactsResult[] = [];

    for (let run = 0; run < 5; run++) {
      spy.reset();
      const res = await runCore(engine, {
        sourceId: 'default',
        slugs: [poisoned, healthyDone],
        sleepMs: 0,
        noEmbed: true,
      });
      poisonedCallsPerRun.push(spy.countFor(poisoned));
      doneSiblingCallsPerRun.push(spy.countFor(healthyDone));
      runResults.push(res);
    }

    expect(poisonedCallsPerRun).toEqual([11, 2, 2, 0, 0]);
    expect(doneSiblingCallsPerRun).toEqual([0, 0, 0, 0, 0]);
    expect(runResults.map(r => r.pages_failed)).toEqual([1, 1, 1, 0, 0]);
    expect(runResults.map(r => r.pages_processed)).toEqual([0, 0, 0, 0, 0]);
    expect(runResults.map(r => r.facts_inserted)).toEqual([0, 0, 0, 0, 0]);
    expect(runResults[2]?.pages_retry_paused).toBe(1);
    expect(runResults[3]?.pages_skipped_retry_paused).toBe(1);
    expect(runResults[4]?.pages_skipped_retry_paused).toBe(1);
    expect(runResults[3]?.pages_skipped).toBe(0);
    expect(runResults[4]?.pages_skipped).toBe(0);

    expect(await auditCounts(engine, poisoned)).toEqual({ terminal: 0, nonExtractable: 0 });
    expect(await activeExtractorFacts(engine, poisoned)).toEqual([{ id: priorId, fact: priorText }]);
    expect(await readConversationReceipt(engine, poisoned)).toMatchObject({
      kind: 'extraction_retry_paused',
      pipeline: 'conversation_facts',
      attempts: 3,
      limit: 3,
      last_error_code: 'malformed_output',
    });

    await seedConversationPage(engine, healthyUnpaused, 'Healthy Sibling Unpaused 10w', 1);
    failW10 = false;
    spy.reset();
    const recovered = await runCore(engine, {
      sourceId: 'default',
      slugs: [poisoned, healthyDone, healthyUnpaused],
      retryPaused: true,
      sleepMs: 0,
      noEmbed: true,
    });

    expect({
      poisonedCalls: spy.countFor(poisoned),
      completedSiblingCalls: spy.countFor(healthyDone),
      unpausedSiblingCalls: spy.countFor(healthyUnpaused),
      processed: recovered.pages_processed,
      failed: recovered.pages_failed,
    }).toEqual({
      poisonedCalls: 1,
      completedSiblingCalls: 0,
      unpausedSiblingCalls: 0,
      processed: 1,
      failed: 0,
    });
    expect(await auditCounts(engine, poisoned)).toEqual({ terminal: 1, nonExtractable: 0 });
    const recoveredFacts = await activeExtractorFacts(engine, poisoned);
    expect(recoveredFacts).toHaveLength(10);
    expect(recoveredFacts.some(f => f.id === priorId)).toBe(false);
    expect(await readConversationReceipt(engine, poisoned)).toBeNull();
    expect(await activeExtractorFacts(engine, healthyDone)).toEqual(doneFactsBefore);
    expect(await activeExtractorFacts(engine, healthyUnpaused)).toEqual([]);
    expect(await auditCounts(engine, healthyUnpaused)).toEqual({ terminal: 0, nonExtractable: 0 });
  });

  test('control: transient W2 failure across 2 runs still recovers automatically on run 3 without force or retryPaused', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}transient-recovery`;
    await seedConversationPage(engine, slug, 'Transient Recovery Control', 3);

    let failW2 = true;
    const spy = installFakeExtractorTransport((s, windowNum) =>
      s === slug && windowNum === 2 && failW2 ? 'malformed' : 'ok',
    );

    const callsPerRun: number[] = [];
    const results: ExtractConversationFactsResult[] = [];
    for (let run = 1; run <= 4; run++) {
      if (run === 3) failW2 = false;
      spy.reset();
      const res = await runCore(engine, {
        sourceId: 'default',
        slugs: [slug],
        sleepMs: 0,
        noEmbed: true,
      });
      callsPerRun.push(spy.countFor(slug));
      results.push(res);
    }

    expect(callsPerRun).toEqual([3, 2, 2, 0]);
    expect(results.map(r => r.pages_failed)).toEqual([1, 1, 0, 0]);
    expect(results.map(r => r.pages_processed)).toEqual([0, 0, 1, 0]);
    expect(results[1]?.pages_retry_paused ?? 0).toBe(0);
    expect(results[2]?.pages_skipped_retry_paused ?? 0).toBe(0);
    expect(results[3]?.pages_skipped_completed).toBe(1);
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
    expect(await activeExtractorFacts(engine, slug)).toHaveLength(3);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
  });

  test('control: valid empty {"facts":[]} extraction completes cleanly without retry state and skips on rerun', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}valid-empty`;
    await seedConversationPage(engine, slug, 'Valid Empty Control', 3);

    const spy = installFakeExtractorTransport(() => 'empty');
    const first = await runCore(engine, {
      sourceId: 'default',
      slugs: [slug],
      sleepMs: 0,
      noEmbed: true,
    });
    const firstCalls = spy.countFor(slug);

    spy.reset();
    const second = await runCore(engine, {
      sourceId: 'default',
      slugs: [slug],
      sleepMs: 0,
      noEmbed: true,
    });
    const secondCalls = spy.countFor(slug);

    expect({
      firstCalls,
      secondCalls,
      firstProcessed: first.pages_processed,
      firstFailed: first.pages_failed,
      firstInserted: first.facts_inserted,
      firstPaused: first.pages_retry_paused ?? 0,
      secondSkippedCompleted: second.pages_skipped_completed,
      secondSkippedPaused: second.pages_skipped_retry_paused ?? 0,
    }).toEqual({
      firstCalls: 3,
      secondCalls: 0,
      firstProcessed: 1,
      firstFailed: 0,
      firstInserted: 0,
      firstPaused: 0,
      secondSkippedCompleted: 1,
      secondSkippedPaused: 0,
    });
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
    expect(await activeExtractorFacts(engine, slug)).toEqual([]);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
  });

  test('control: rotating window failures (W1 -> W2 -> W3) do not pause on run 3 and auto-recover on run 4', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}rotating-windows`;
    await seedConversationPage(engine, slug, 'Rotating Windows Control', 3);

    let failingWindow: number | null = 1;
    const spy = installFakeExtractorTransport((s, windowNum) =>
      s === slug && failingWindow === windowNum ? 'malformed' : 'ok',
    );

    const callsPerRun: number[] = [];
    const results: ExtractConversationFactsResult[] = [];
    for (const bad of [1, 2, 3, null] as const) {
      failingWindow = bad;
      spy.reset();
      const res = await runCore(engine, {
        sourceId: 'default',
        slugs: [slug],
        sleepMs: 0,
        noEmbed: true,
      });
      callsPerRun.push(spy.countFor(slug));
      results.push(res);
    }

    expect(callsPerRun).toEqual([2, 3, 3, 1]);
    expect(results.map(r => r.pages_failed)).toEqual([1, 1, 1, 0]);
    expect(results.map(r => r.pages_processed)).toEqual([0, 0, 0, 1]);
    expect(results[2]?.pages_retry_paused ?? 0).toBe(0);
    expect(results[3]?.pages_skipped_retry_paused ?? 0).toBe(0);
    expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
    expect(await activeExtractorFacts(engine, slug)).toHaveLength(3);
    expect(await readConversationReceipt(engine, slug)).toBeNull();
  });

  // gbrain#11579, second half: the sections finished before a failed model call are kept.
  const doctorGroups = async (engine: BrainEngine) => {
    const checks = await extractionInputTruncatedEntry.run({ engine } as DoctorContext);
    const check = (Array.isArray(checks) ? checks : []).find(c => c.name === 'extraction_input_truncated')!;
    return { check, groups: (check.details as { groups: Array<Record<string, unknown>> }).groups };
  };
  const option = (slug: string, n: number) => `Alice Example prefers schedule option ${n} for ${slug}`;
  const factsOf = async (engine: BrainEngine, slug: string) => (await activeExtractorFacts(engine, slug)).map(f => f.fact);
  const onBrain = async (managed: boolean, slug: string, windows: number, run: (engine: BrainEngine, put: (windows: number, frontmatter?: string) => Promise<void>) => Promise<void>) => {
    if (!managed) {
      const engine = opts.getEngine();
      const put = (n: number) => seedConversationPage(engine, slug, 'Example', n);
      await put(windows);
      return run(engine, put);
    }
    await managedBrain(async ({ engine, ctx }) => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('facts.extraction_model', TEST_MODEL);
      await engine.setConfig('facts.agent_noise_scrubber', 'off');
      const put = async (n: number, frontmatter = '') => {
        const current = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: crypto.randomUUID(),
          content: `---\ntitle: Example\ntype: conversation\n${frontmatter}---\n\n${buildWindowedTranscript(slug, n)}\n`, ...(current ? { expected_revision: current.revision } : {}) } });
        await disposePersistenceConsumer(engine);
      };
      await put(windows);
      await run(engine, put);
    }, { databaseUrl: opts.databaseUrl?.() });
  };

  for (const managed of [false, true]) for (const how of ['rate_limited', 'malformed'] as const) for (const withPrior of [false, true]) {
    test(`finished sections survive a ${how} call (managed: ${managed}, prior facts: ${withPrior})`, async () => {
      const slug = `${TEST_SLUG_PREFIX}keep`;
      await onBrain(managed, slug, withPrior ? 1 : 4, async (engine, put) => {
        let failing = true;
        const spy = installFakeExtractorTransport((_, n) => n === 3 && failing ? how : 'ok');
        const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, overrideDisabled: true, ...extra });
        if (withPrior) {
          await run({ extractor: async () => [{ fact: 'An earlier fact', kind: 'fact', confidence: 0.9, entity_slug: null, source: 'test', notability: 'high' }] });
          await put(4);
        }
        const prior = withPrior ? await activeExtractorFacts(engine, slug) : null;
        if (prior) expect(prior.map(f => f.fact)).toEqual(['An earlier fact']);
        const audits = await auditCounts(engine, slug);
        const windows: number[][] = [];
        for (let i = 0; i < 5; i++) {
          spy.reset();
          const result = await run();
          windows.push(spy.calls.map(c => c.windowNum));
          if (i < 3) expect(result).toMatchObject({ pages_failed: 1, pages_processed: 0, budget_cut_pages: [{ slug, failed_section: 3, segments_completed: 2, segments_total: 4 }] });
          expect(await auditCounts(engine, slug)).toEqual(audits);
          expect((await findFreshExtractionOutcomes(engine, 'default', [(await engine.getPage(slug, { sourceId: 'default' }))!])).size).toBe(0);
          if (prior) expect(await activeExtractorFacts(engine, slug)).toEqual(prior);
          else expect(await factsOf(engine, slug)).toEqual([option(slug, 1), option(slug, 2)]);
        }
        expect(windows).toEqual(how === 'rate_limited' ? [[1, 2, 3], [3], [3], [3], [3]] : [[1, 2, 3, 3], [3, 3], [3, 3], [], []]);
        const { groups } = await doctorGroups(engine);
        expect(groups.find(g => g.kind === 'unfinished_sections')).toMatchObject({ pages: 1, sections_left: 2, samples: [`default:${slug} (2 of 4 sections saved, 2 left)`] });
        failing = false;
        spy.reset();
        expect(await run({ retryPaused: how === 'malformed' })).toMatchObject({ pages_processed: 1, pages_failed: 0 });
        expect(spy.calls.map(c => c.windowNum)).toEqual([3, 4]);
        expect((await factsOf(engine, slug)).sort()).toEqual([1, 2, 3, 4].map(n => option(slug, n)));
        expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
        expect(await readConversationReceipt(engine, slug)).toBeNull();
        expect((await doctorGroups(engine)).groups).toEqual([]);
      });
    }, 120_000);
  }

  for (const managed of [false, true]) test(`each later failure keeps the sections finished since the last one (managed: ${managed})`, async () => {
    const slug = `${TEST_SLUG_PREFIX}advance`;
    await onBrain(managed, slug, 4, async engine => {
      let bad: number | null = null;
      const spy = installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
      const windows: number[][] = [];
      for (const next of [2, 3, 4, null]) {
        bad = next;
        spy.reset();
        await runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, overrideDisabled: true });
        windows.push(spy.calls.map(c => c.windowNum));
      }
      expect(windows).toEqual([[1, 2, 2], [2, 3, 3], [3, 4, 4], [4]]);
      expect((await factsOf(engine, slug)).sort()).toEqual([1, 2, 3, 4].map(n => option(slug, n)));
      expect(await auditCounts(engine, slug)).toEqual({ terminal: 1, nonExtractable: 0 });
    });
  }, 120_000);

  for (const managed of [false, true]) test(`an edited page ignores the saved sections and keeps its visible facts until it is done (managed: ${managed})`, async () => {
    const slug = `${TEST_SLUG_PREFIX}edited`;
    await onBrain(managed, slug, 3, async (engine, put) => {
      let bad: number | null = 3;
      const spy = installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, overrideDisabled: true });
      await run();
      const visible = await activeExtractorFacts(engine, slug);
      expect(visible).toHaveLength(2);
      await put(4);
      expect((await doctorGroups(engine)).groups).toEqual([]);
      spy.reset();
      await run();
      expect(spy.calls.map(c => c.windowNum)).toEqual([1, 2, 3, 3]);
      expect(await activeExtractorFacts(engine, slug)).toEqual(visible);
      bad = null;
      spy.reset();
      expect((await run()).pages_processed).toBe(1);
      expect(spy.calls.map(c => c.windowNum)).toEqual([3, 4]);
      expect((await factsOf(engine, slug)).sort()).toEqual([1, 2, 3, 4].map(n => option(slug, n)));
    });
  }, 120_000);

  for (const outcome of ['fails', 'completes'] as const) for (const mid of ['edit', 'folder rule'] as const) test(`no section is published wider than a page that turned private during a run that ${outcome} (${mid})`, async () => {
    const engine = opts.getEngine();
    const root = mkdtempSync(join(tmpdir(), 'retry-private-'));
    const slug = `${TEST_SLUG_PREFIX}turned-private`;
    const put = (frontmatter: Record<string, unknown>) => engine.putPage(slug, { type: 'conversation', title: 'Example', compiled_truth: 'Summary', timeline: '', frontmatter: { raw_transcript: 'transcript.txt', ...frontmatter } });
    writeFileSync(join(root, 'transcript.txt'), buildWindowedTranscript(slug, 3));
    try {
      await engine.setConfig('sync.repo_path', root);
      await engine.setConfig('facts.default_visibility', 'world');
      await put({});
      installFakeExtractorTransport((_, n) => n === 3 && outcome === 'fails' ? 'malformed' : 'ok');
      duringModelCall = async n => {
        if (n !== 2) return;
        if (mid === 'edit') await put({ visibility: 'private' });
        else engine.isFolderRestricted = async () => true;
      };
      await runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true });
      const stored = await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE source_markdown_slug = $1 AND source = $2 AND expired_at IS NULL`, [slug, PER_SEGMENT_SOURCE_PREFIX]);
      expect(stored.filter(f => f.visibility !== 'private')).toEqual([]);
      if (mid === 'folder rule') expect(stored).toHaveLength(outcome === 'fails' ? 2 : 3);
    } finally {
      duringModelCall = null;
      Reflect.deleteProperty(engine, 'isFolderRestricted');
      await engine.executeRaw("DELETE FROM config WHERE key IN ('sync.repo_path', 'facts.default_visibility')");
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const outcome of ['fails', 'completes'] as const) for (const purge of [true, false]) test(`a run that ${outcome} ends cleanly when its page was removed meanwhile (purge: ${purge})`, async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}gone-${outcome}-${purge}`;
    await seedConversationPage(engine, slug, 'Example', 3);
    const deletes: Awaited<ReturnType<typeof dispatchToolCall>>[] = [];
    try {
      await engine.setConfig('facts.default_visibility', 'world');
      installFakeExtractorTransport((_, n) => n === 3 && outcome === 'fails' ? 'malformed' : 'ok');
      duringModelCall = async n => {
        if (n !== 2) return;
        duringModelCall = null;
        const shown = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        deletes.push(await dispatchToolCall(engine, 'delete_page', { slug, ...(purge ? { purge: true, expected_revision: shown!.revision } : { force: true }) }, { remote: false }));
      };
      const run = await runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true });
      expect(deletes.map(d => d.isError ? d.content : 'deleted')).toEqual(['deleted']);
      expect(await engine.getPage(slug, { sourceId: 'default' })).toBeNull();
      expect(await engine.executeRaw(`SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = $1`, [slug])).toEqual([{ n: 0 }]);
      expect({ failed: run.pages_failed, disappeared: run.pages_skipped_disappeared }).toEqual(outcome === 'fails' ? { failed: 1, disappeared: 0 } : { failed: 0, disappeared: 1 });
    } finally {
      duringModelCall = null;
      await engine.executeRaw("DELETE FROM config WHERE key = 'facts.default_visibility'");
    }
  });

  test('a run whose page was renamed meanwhile leaves the sections a run under the new name saved', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}renamed`;
    const renamed = `${slug}-new`;
    await seedConversationPage(engine, slug, 'Example', 2);
    await seedPriorActiveFact(engine, slug, 'An earlier fact');
    const saved = () => engine.executeRaw(`SELECT occurrence_id::int, state, output FROM page_segment_derivations d JOIN pages p ON p.id = d.page_id WHERE p.slug = $1 ORDER BY 1`, [renamed]);
    const run = (name: string) => runCore(engine, { sourceId: 'default', slugs: [name], sleepMs: 0, noEmbed: true });
    let successor: Record<string, unknown>[] = [];
    let decline = false;
    let paid = 0;
    const answer = async (o: ChatOpts, n: number): Promise<ChatResult> => {
      paid++;
      if (decline) return { ...makeChatResult(''), stopReason: 'refusal' };
      return n === 2 ? makeChatResult('not valid json {{{') : makeChatResult(JSON.stringify({ facts: [{ fact: `Alice Example prefers option ${n}`, kind: 'preference', entity: null, confidence: 0.9, notability: 'high' }] }));
    };
    let started = false;
    __setChatTransportForTests(async (o: ChatOpts) => {
      const n = Number(MARKER_RE.exec(promptTextOf(o))?.[2]);
      if (!started) {
        started = true;
        expect(await engine.updateSlug(slug, renamed, { sourceId: 'default' })).toBe(1);
        await run(renamed);
        successor = await saved();
        decline = true;
      }
      return answer(o, n);
    });
    await run(slug);
    expect(successor.length).toBeGreaterThan(0);
    expect(await saved()).toEqual(successor);
    decline = false;
    paid = 0;
    await run(renamed);
    expect(paid).toBe(2);
  });

  // Needs two connections: the edit is still uncommitted while the run saves its finished section.
  test.skipIf(!opts.databaseUrl)('a save waits for a page edit in progress and takes its privacy', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}edit-in-progress`;
    await seedConversationPage(engine, slug, 'Example', 2);
    let edit: Promise<unknown> | undefined;
    try {
      await engine.setConfig('facts.default_visibility', 'world');
      installFakeExtractorTransport((_, n) => n === 2 ? 'malformed' : 'ok');
      duringModelCall = async n => {
        if (n !== 2 || edit) return;
        await new Promise<void>((started, failed) => {
          edit = engine.transaction(async tx => {
            await tx.lockPageKeys([{ sourceId: 'default', slug }]);
            await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = 'default' AND slug = $1`, [slug]);
            started();
            await new Promise(resolve => setTimeout(resolve, 1500));
          });
          edit.catch(failed);
        });
      };
      expect(await runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true })).toMatchObject({ pages_failed: 1, pages_partial: 1 });
      await edit;
      const stored = await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE source_markdown_slug = $1 AND source = $2 AND expired_at IS NULL`, [slug, PER_SEGMENT_SOURCE_PREFIX]);
      expect(stored).toEqual([{ visibility: 'private' }]);
    } finally {
      duringModelCall = null;
      await edit;
      await engine.executeRaw("DELETE FROM config WHERE key = 'facts.default_visibility'");
    }
  }, 60_000);

  for (const outcome of ['fails', 'completes'] as const) for (const withPrior of [false, true]) test(`a run that lost its page lock writes nothing over its successor (${outcome}, prior facts: ${withPrior})`, async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}lost-lock`;
    await seedConversationPage(engine, slug, 'Example', 3);
    if (withPrior) await seedPriorActiveFact(engine, slug, 'An earlier fact');
    let takeOver = false;
    let bad: number | null = 3;
    installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
    const run = (extra: Partial<ExtractConversationFactsCoreOpts> = {}) => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, ...extra });
    const state = async () => ({ facts: await activeExtractorFacts(engine, slug), saved: await engine.executeRaw(`SELECT occurrence_id::int, state, output FROM page_segment_derivations d JOIN pages p ON p.id = d.page_id WHERE p.slug = $1 ORDER BY 1`, [slug]) });
    await run();
    const successor = await state();
    expect(successor.saved.length).toBeGreaterThan(0);
    bad = outcome === 'fails' ? 2 : null;
    duringModelCall = async n => {
      if (n !== 2 || takeOver) return;
      takeOver = true;
      await engine.executeRaw(`UPDATE gbrain_cycle_locks SET acquisition_token = gen_random_uuid() WHERE id LIKE $1`, [`%${slug}`]);
    };
    try { await run({ force: true }).catch(() => {}); } finally {
      duringModelCall = null;
      await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id LIKE $1', [`%${slug}`]);
    }
    expect(takeOver).toBe(true);
    expect(await state()).toEqual(successor);
  });

  test('a managed page that turned private during the run publishes nothing from before the change', async () => {
    const slug = `${TEST_SLUG_PREFIX}managed-private`;
    await onBrain(true, slug, 3, async (engine, put) => {
      await engine.setConfig('facts.default_visibility', 'world');
      let bad: number | null = 3;
      installFakeExtractorTransport((_, n) => n === bad ? 'malformed' : 'ok');
      const run = () => runCore(engine, { sourceId: 'default', slugs: [slug], sleepMs: 0, noEmbed: true, overrideDisabled: true });
      duringModelCall = async n => { if (n === 2) { duringModelCall = null; await put(3, 'visibility: private\n'); } };
      try { await run(); } finally { duringModelCall = null; }
      expect(await activeExtractorFacts(engine, slug)).toEqual([]);
      bad = null;
      expect((await run()).pages_processed).toBe(1);
      const stored = await engine.executeRaw<{ visibility: string }>(`SELECT visibility FROM facts WHERE source_markdown_slug = $1 AND source = $2 AND expired_at IS NULL`, [slug, PER_SEGMENT_SOURCE_PREFIX]);
      expect(stored.map(f => f.visibility)).toEqual(['private', 'private', 'private']);
    });
  }, 120_000);

  test('the command and doctor say how many sections are left, and the pause keeps the saved ones', async () => {
    const engine = opts.getEngine();
    const slug = `${TEST_SLUG_PREFIX}left`;
    await seedConversationPage(engine, slug, 'Left', 3);
    installFakeExtractorTransport((_, n) => n === 2 ? 'malformed' : 'ok');
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const exit = spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit:${code}`); }) as never);
    const printed = async () => {
      log.mockClear();
      await runExtractConversationFacts(engine, ['--source-id', 'default', '--types', 'conversation', '--sleep', '0']).catch(e => { if (!String(e).includes('exit:')) throw e; });
      return log.mock.calls.map(c => String(c[0])).join('\n');
    };
    try {
      expect(await printed()).toContain(`Unfinished: ${slug}: section 2 failed; 1 of 3 section(s) saved, 2 left`);
      const { check } = await doctorGroups(engine);
      expect(check.status).toBe('ok');
      expect(check.message).toContain(`${slug} (1 of 3 sections saved, 2 left)`);
      await printed();
      for (let i = 0; i < 2; i++) expect(await printed()).toContain(`section 2 failed 3 times (malformed_output); 1 of 3 sections saved, 2 left. Try again`);
      const paused = await doctorGroups(engine);
      expect(paused.check.status).toBe('warn');
      expect(paused.groups.map(g => g.kind)).toEqual(['extraction_retry_paused', 'unfinished_sections']);
    } finally { exit.mockRestore(); error.mockRestore(); log.mockRestore(); }
  });
}
