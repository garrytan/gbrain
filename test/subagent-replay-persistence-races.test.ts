/**
 * Regression suite for paired subagent tool-execution replay & persistence races:
 * - #12092: Concurrent replay / oneshot banking must claim ordinals atomically
 *   so non-idempotent tools never execute twice and concurrent oneshot plans
 *   never commit a mixed ledger.
 * - #12094: A stale persistToolExecFailed after completion must never contradict
 *   a settled complete execution in subagent_messages or oneshot written_refs.
 *
 * Dual-topology: runs on PGLite in the unit lane and on real Docker PG16 via
 * test/e2e/subagent-replay-persistence-races-postgres.test.ts.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { DoomLoopTracker, DEFAULT_DOOM_LOOP_CONFIG } from '../src/core/minions/doom-loop.ts';
import {
  loadPriorMessages,
  loadPriorTools,
  loadPriorToolsV2,
  persistMessage,
  persistToolExecPending,
  persistToolExecComplete,
  persistToolExecFailed,
} from '../src/core/minions/handlers/subagent-persistence.ts';
import {
  reconcileGatewayReplay,
  reconcileDirectReplay,
} from '../src/core/minions/handlers/subagent-replay.ts';
import {
  runSubagentOneshot,
  ONESHOT_TOOL_USE_ID_PREFIX,
  type OneshotArgs,
} from '../src/core/minions/handlers/subagent-oneshot.ts';
import type { ContentBlock, MinionJobContext, SubagentHandlerData, ToolDef } from '../src/core/minions/types.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  resetGateway,
  type ChatBlock,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { makeSubagentHandler } from '../src/core/minions/handlers/subagent.ts';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

async function makeJobCtx(engine: BrainEngine, data: Record<string, unknown> = { prompt: 'x' }): Promise<MinionJobContext> {
  const job = await new MinionQueue(engine).add('subagent', data, {}, { allowProtectedSubmit: true });
  return {
    id: job.id,
    name: 'subagent',
    data,
    attempts_made: 1,
    idempotency_key: null,
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 120_000,
    shutdownSignal: new AbortController().signal,
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: async () => {},
    isActive: async () => true,
    readInbox: async () => [],
  };
}

function makeBarrier(count: number): () => Promise<void> {
  let remaining = count;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  return async () => {
    remaining -= 1;
    if (remaining <= 0) release();
    await gate;
  };
}

function makeOneshotChatStub(text: string, onCall?: () => Promise<void>): OneshotArgs['_chat'] {
  return (async () => {
    if (onCall) await onCall();
    return {
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end' as ChatResult['stopReason'],
      usage: { input_tokens: 50, output_tokens: 25, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6',
      providerId: 'anthropic',
    };
  }) as OneshotArgs['_chat'];
}

for (const backend of testBackends()) {
  describe(`[${backend}] subagent replay & persistence races (#12092 + #12094)`, () => {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let engine: BrainEngine;

    beforeAll(async () => {
      factory = await freshBrainFactory(backend, databaseUrl);
    }, 60_000);

    afterAll(async () => {
      await factory.dispose();
    });

    beforeEach(async () => {
      engine = await factory.fresh();
    });

    test('#12092: concurrent gateway replay executes a non-idempotent tool strictly once', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'run once' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool-call',
          toolCallId: 'call_once_1',
          toolName: 'count_once',
          input: { target: 'acme-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
      });

      const priorMessages = await loadPriorMessages(engine, ctx.id);
      const priorTools = await loadPriorTools(engine, ctx.id);
      expect(priorTools).toHaveLength(0);

      let effects = 0;
      const countOnceTool: ToolDef = {
        name: 'count_once',
        description: 'Non-idempotent counter',
        input_schema: { type: 'object' },
        idempotent: false,
        async execute() {
          effects += 1;
          await new Promise(r => setTimeout(r, 25));
          return { effect: effects };
        },
      };

      const runAttempt = () => reconcileGatewayReplay({
        engine,
        jobId: ctx.id,
        priorMessages: structuredClone(priorMessages),
        priorTools: structuredClone(priorTools),
        toolDefs: [countOnceTool],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      });

      const settled = await Promise.allSettled([runAttempt(), runAttempt()]);
      const fulfilled = settled.filter(s => s.status === 'fulfilled');
      const rejected = settled.filter(s => s.status === 'rejected');

      expect(effects).toBe(1);
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.status).toBe('complete');
      expect(ledger[0]!.output).toEqual({ effect: 1 });

      const messages = await loadPriorMessages(engine, ctx.id);
      expect(messages).toHaveLength(3);
      const resultBlock = messages[2]!.content_blocks[0] as unknown as Record<string, unknown>;
      expect(resultBlock.output).toEqual({ effect: 1 });
      expect(resultBlock.isError).toBeUndefined();

      // Reloading and retrying after the losing attempt settles succeeds with zero extra effects.
      const retry = await reconcileGatewayReplay({
        engine,
        jobId: ctx.id,
        priorMessages: await loadPriorMessages(engine, ctx.id),
        priorTools: await loadPriorTools(engine, ctx.id),
        toolDefs: [countOnceTool],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      });
      expect(effects).toBe(1);
      expect(retry.chatMessages).toHaveLength(3);
    });

    test('#12092: concurrent direct replay executes a non-idempotent tool strictly once', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'run once direct' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool_use',
          id: 'toolu_once_1',
          name: 'count_once',
          input: { target: 'acme-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'claude-sonnet-4-6',
      });

      const priorMessages = await loadPriorMessages(engine, ctx.id);
      const priorTools = await loadPriorTools(engine, ctx.id);

      let effects = 0;
      const countOnceTool: ToolDef = {
        name: 'count_once',
        description: 'Non-idempotent counter',
        input_schema: { type: 'object' },
        idempotent: false,
        async execute() {
          effects += 1;
          await new Promise(r => setTimeout(r, 25));
          return { effect: effects };
        },
      };

      const runAttempt = () => reconcileDirectReplay({
        engine,
        ctx,
        priorMessages: structuredClone(priorMessages),
        priorTools: structuredClone(priorTools),
        toolDefs: [countOnceTool],
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
        nextMessageIdx: 2,
      });

      const settled = await Promise.allSettled([runAttempt(), runAttempt()]);
      expect(effects).toBe(1);
      expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter(s => s.status === 'rejected')).toHaveLength(1);

      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.status).toBe('complete');
      expect(ledger[0]!.output).toEqual({ effect: 1 });
    });

    test('#12092: previously recorded idempotent pending work remains resumable while non-idempotent refuses', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'resume pending' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool-call',
          toolCallId: 'call_idem_1',
          toolName: 'search_notes',
          input: { q: 'alice-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
      });
      const firstClaim = await persistToolExecPending(engine, ctx.id, 1, 0, 'call_idem_1', 'search_notes', { q: 'alice-example' });
      expect(firstClaim.claimed).toBe(true);

      let runs = 0;
      const idemTool: ToolDef = {
        name: 'search_notes',
        description: 'Idempotent search',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute() {
          runs += 1;
          return { hits: ['alice-example'] };
        },
      };

      const res = await reconcileGatewayReplay({
        engine,
        jobId: ctx.id,
        priorMessages: await loadPriorMessages(engine, ctx.id),
        priorTools: await loadPriorTools(engine, ctx.id),
        toolDefs: [idemTool],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      });

      expect(runs).toBe(1);
      expect(res.chatMessages).toHaveLength(3);
      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger[0]!.status).toBe('complete');
      expect(ledger[0]!.output).toEqual({ hits: ['alice-example'] });

      // Non-idempotent pending work still refuses to re-run on resume.
      const ctx2 = await makeJobCtx(engine, { prompt: 'non-idem pending' });
      await persistMessage(engine, ctx2.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'non-idem pending' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx2.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool-call',
          toolCallId: 'call_non_idem_1',
          toolName: 'count_once',
          input: {},
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx2.id, 1, 0, 'call_non_idem_1', 'count_once', {});
      let nonIdemRuns = 0;
      await expect(reconcileGatewayReplay({
        engine,
        jobId: ctx2.id,
        priorMessages: await loadPriorMessages(engine, ctx2.id),
        priorTools: await loadPriorTools(engine, ctx2.id),
        toolDefs: [{
          name: 'count_once',
          description: 'Non-idempotent',
          input_schema: { type: 'object' },
          idempotent: false,
          async execute() { nonIdemRuns += 1; return { ok: true }; },
        }],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      })).rejects.toThrow(/non-idempotent tool "count_once" pending on resume/);
      expect(nonIdemRuns).toBe(0);
    });

    test('#12092: concurrent oneshot attempts with different plan lengths never commit a mixed ledger', async () => {
      const suffix = 'race01';
      const data: SubagentHandlerData = {
        prompt: 'Synthesize notes for alice-example',
        allowed_slug_prefixes: ['wiki/personal/reflections/*', 'wiki/originals/*'],
        oneshot_slug_suffix: suffix,
        mode: 'oneshot',
        require_writes: true,
      };
      const ctx = await makeJobCtx(engine, data as unknown as Record<string, unknown>);

      const slugA0 = `wiki/personal/reflections/2026-12-17-plan-a-${suffix}`;
      const slugB0 = `wiki/personal/reflections/2026-12-17-plan-b0-${suffix}`;
      const slugB1 = `wiki/originals/ideas/2026-12-17-plan-b1-${suffix}`;

      const planA = JSON.stringify({
        pages: [{ slug: slugA0, title: 'Plan A', type: 'note', body: 'Notes about [[alice-example]].' }],
        skipped: false,
        skip_reason: null,
      });
      const planB = JSON.stringify({
        pages: [
          { slug: slugB0, title: 'Plan B0', type: 'note', body: `Part 0 referencing [[${slugB1}]].` },
          { slug: slugB1, title: 'Plan B1', type: 'note', body: `Part 1 referencing [[${slugB0}]].` },
        ],
        skipped: false,
        skip_reason: null,
      });

      const writtenSlugs: string[] = [];
      const putPageTool: ToolDef = {
        name: 'brain_put_page',
        description: 'Put page stub',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute(input: unknown) {
          const slug = String((input as Record<string, unknown>).slug ?? '');
          writtenSlugs.push(slug);
          await new Promise(r => setTimeout(r, 15));
          return { slug, ok: true };
        },
      };

      const barrier = makeBarrier(2);
      const makeArgs = (responseJson: string): OneshotArgs => ({
        engine,
        ctx,
        data,
        model: 'anthropic:claude-sonnet-4-6',
        maxOutputTokens: 4096,
        putPageTool,
        leaseKey: 'anthropic:messages',
        maxConcurrent: 32,
        leaseTtlMs: 120_000,
        _chat: makeOneshotChatStub(responseJson, barrier),
      });

      const settled = await Promise.allSettled([
        runSubagentOneshot(makeArgs(planA)),
        runSubagentOneshot(makeArgs(planB)),
      ]);

      const fulfilled = settled.filter(s => s.status === 'fulfilled');
      const rejected = settled.filter(s => s.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const rows = await engine.executeRaw<{ tool_use_id: string; ordinal: number; status: string; slug: string }>(
        `SELECT tool_use_id, ordinal, status, input->>'slug' AS slug
           FROM subagent_tool_executions
          WHERE job_id = $1 AND tool_use_id LIKE $2
          ORDER BY ordinal`,
        [ctx.id, `${ONESHOT_TOOL_USE_ID_PREFIX}%`],
      );
      // Every ledger row must belong to the SAME invocation (no mixed plan).
      const invPrefixes = new Set(rows.map(r => r.tool_use_id.replace(/-p\d+$/, '')));
      expect(invPrefixes.size).toBe(1);
      const ledgerSlugs = rows.map(r => r.slug);
      expect(
        JSON.stringify(ledgerSlugs) === JSON.stringify([slugA0]) ||
        JSON.stringify(ledgerSlugs) === JSON.stringify([slugB0, slugB1]),
      ).toBe(true);
      expect(writtenSlugs).toEqual(ledgerSlugs);
    });

    test('#12094: stale gateway replay with missing tool renders committed output without isError', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'probe' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool-call',
          toolCallId: 'call_probe_1',
          toolName: 'probe',
          input: { target: 'acme-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx.id, 1, 0, 'call_probe_1', 'probe', { target: 'acme-example' });

      // Stale worker snapshots while the row is still pending.
      const staleMessages = await loadPriorMessages(engine, ctx.id);
      const staleTools = await loadPriorTools(engine, ctx.id);
      expect(staleTools[0]!.status).toBe('pending');

      // Winning worker completes the execution in the ledger.
      const committedOutput = { ok: true, answer: 'acme-example-verified' };
      await persistToolExecComplete(engine, ctx.id, 1, 0, 'call_probe_1', committedOutput);

      // Stale worker replays with an empty tool registry.
      const reconciled = await reconcileGatewayReplay({
        engine,
        jobId: ctx.id,
        priorMessages: staleMessages,
        priorTools: staleTools,
        toolDefs: [],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      });

      // Winning worker later tries to append the successful tool-result at message_idx 2.
      await persistMessage(engine, ctx.id, {
        message_idx: 2,
        role: 'user',
        content_blocks: [{
          type: 'tool-result',
          toolCallId: 'call_probe_1',
          toolName: 'probe',
          output: committedOutput,
        } as unknown as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });

      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.status).toBe('complete');
      expect(ledger[0]!.output).toEqual(committedOutput);
      expect(ledger[0]!.error).toBeNull();

      const messages = await loadPriorMessages(engine, ctx.id);
      expect(messages).toHaveLength(3);
      const savedBlock = messages[2]!.content_blocks[0] as unknown as Record<string, unknown>;
      expect(savedBlock.output).toEqual(committedOutput);
      expect(savedBlock.isError).toBeUndefined();

      const returnedBlocks = reconciled.chatMessages[2]!.content as Array<Record<string, unknown>>;
      expect(returnedBlocks[0]!.output).toEqual(committedOutput);
      expect(returnedBlocks[0]!.isError).toBeUndefined();
    });

    test('#12094: genuinely pending unavailable tool still records a failure', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'probe' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool-call',
          toolCallId: 'call_probe_pending',
          toolName: 'probe',
          input: {},
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx.id, 1, 0, 'call_probe_pending', 'probe', {});

      await reconcileGatewayReplay({
        engine,
        jobId: ctx.id,
        priorMessages: await loadPriorMessages(engine, ctx.id),
        priorTools: await loadPriorTools(engine, ctx.id),
        toolDefs: [],
        signal: new AbortController().signal,
        jobDeadlineAtMs: Date.now() + 30_000,
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
      });

      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger[0]!.status).toBe('failed');
      const messages = await loadPriorMessages(engine, ctx.id);
      const savedBlock = messages[2]!.content_blocks[0] as unknown as Record<string, unknown>;
      expect(savedBlock.isError).toBe(true);
      expect(String(savedBlock.output)).toContain('not available');
    });

    test('#12094: stale direct replay and throwing idempotent execute honor settled complete output', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'direct probe' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool_use',
          id: 'toolu_probe_1',
          name: 'probe',
          input: { target: 'acme-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx.id, 1, 0, 'toolu_probe_1', 'probe', { target: 'acme-example' });

      const staleMessages = await loadPriorMessages(engine, ctx.id);
      const staleTools = await loadPriorTools(engine, ctx.id);
      const committedOutput = { ok: true, source: 'winner' };

      // Simulate an idempotent tool whose execution races: winner settles complete
      // right before this stale invocation throws.
      const racingTool: ToolDef = {
        name: 'probe',
        description: 'Racing idempotent probe',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute() {
          await persistToolExecComplete(engine, ctx.id, 1, 0, 'toolu_probe_1', committedOutput);
          throw new Error('stale worker timed out');
        },
      };

      const res = await reconcileDirectReplay({
        engine,
        ctx,
        priorMessages: staleMessages,
        priorTools: staleTools,
        toolDefs: [racingTool],
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
        nextMessageIdx: 2,
      });

      const block = res.synthesizedUserBlocks![0] as unknown as Record<string, unknown>;
      expect(block.is_error).toBeUndefined();
      expect(block.content).toBe(JSON.stringify(committedOutput));

      const messages = await loadPriorMessages(engine, ctx.id);
      const saved = messages[2]!.content_blocks[0] as unknown as Record<string, unknown>;
      expect(saved.is_error).toBeUndefined();
      expect(saved.content).toBe(JSON.stringify(committedOutput));
    });

    test('#12094: oneshot recovery stale failure after completion reports complete in written_refs', async () => {
      const suffix = 'rec01';
      const slug = `wiki/personal/reflections/2026-12-17-recovered-${suffix}`;
      const data: SubagentHandlerData = {
        prompt: 'Recover oneshot ledger',
        allowed_slug_prefixes: ['wiki/personal/reflections/*'],
        oneshot_slug_suffix: suffix,
        mode: 'oneshot',
        require_writes: true,
      };
      const ctx = await makeJobCtx(engine, data as unknown as Record<string, unknown>);
      const toolUseId = `${ONESHOT_TOOL_USE_ID_PREFIX}deadbeef-p0`;
      await persistToolExecPending(engine, ctx.id, 1, 0, toolUseId, 'brain_put_page', {
        slug,
        content: '# Recovered\n\nLinks to [[alice-example]].',
      });

      // Recovery executes putPageTool, but a concurrent winner settles complete
      // right before this recovery's execute throws.
      const racingPutPage: ToolDef = {
        name: 'brain_put_page',
        description: 'Racing put page',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute() {
          await persistToolExecComplete(engine, ctx.id, 1, 0, toolUseId, { slug, ok: true });
          throw new Error('stale recovery error');
        },
      };

      const outcome = await runSubagentOneshot({
        engine,
        ctx,
        data,
        model: 'anthropic:claude-sonnet-4-6',
        maxOutputTokens: 4096,
        putPageTool: racingPutPage,
        leaseKey: 'anthropic:messages',
        maxConcurrent: 32,
        leaseTtlMs: 120_000,
        _chat: makeOneshotChatStub('unused'),
      });

      expect(outcome.kind).toBe('done');
      if (outcome.kind === 'done') {
        expect(outcome.result.written_refs).toEqual([{ slug, status: 'complete' }]);
      }
      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger[0]!.status).toBe('complete');
      expect(ledger[0]!.error).toBeNull();
    });

    test('#12094: stale direct replay with missing tool renders committed output without is_error', async () => {
      const ctx = await makeJobCtx(engine);
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: 'direct missing tool' } as ContentBlock],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      });
      await persistMessage(engine, ctx.id, {
        message_idx: 1,
        role: 'assistant',
        content_blocks: [{
          type: 'tool_use',
          id: 'toolu_missing_1',
          name: 'probe',
          input: { target: 'acme-example' },
        } as unknown as ContentBlock],
        tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx.id, 1, 0, 'toolu_missing_1', 'probe', { target: 'acme-example' });

      const staleMessages = await loadPriorMessages(engine, ctx.id);
      const staleTools = await loadPriorTools(engine, ctx.id);
      const committedOutput = { ok: true, answer: 'direct-committed' };
      await persistToolExecComplete(engine, ctx.id, 1, 0, 'toolu_missing_1', committedOutput);

      const res = await reconcileDirectReplay({
        engine,
        ctx,
        priorMessages: staleMessages,
        priorTools: staleTools,
        toolDefs: [],
        tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
        nextMessageIdx: 2,
      });

      const block = res.synthesizedUserBlocks![0] as unknown as Record<string, unknown>;
      expect(block.is_error).toBeUndefined();
      expect(block.content).toBe(JSON.stringify(committedOutput));

      const messages = await loadPriorMessages(engine, ctx.id);
      const saved = messages[2]!.content_blocks[0] as unknown as Record<string, unknown>;
      expect(saved.is_error).toBeUndefined();
      expect(saved.content).toBe(JSON.stringify(committedOutput));
    });

    test('#12092: resuming idempotent pending row adopts complete/failed outcome settled before claim without re-executing', async () => {
      for (const settleTo of ['complete', 'failed'] as const) {
        const ctx = await makeJobCtx(engine, { prompt: `adopt-${settleTo}` });
        await persistMessage(engine, ctx.id, {
          message_idx: 0,
          role: 'user',
          content_blocks: [{ type: 'text', text: `adopt ${settleTo}` } as ContentBlock],
          tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
        });
        await persistMessage(engine, ctx.id, {
          message_idx: 1,
          role: 'assistant',
          content_blocks: [{
            type: 'tool-call',
            toolCallId: `call_adopt_${settleTo}`,
            toolName: 'search_notes',
            input: { q: 'acme-example' },
          } as unknown as ContentBlock],
          tokens_in: 10, tokens_out: 5, tokens_cache_read: null, tokens_cache_create: null, model: 'anthropic:claude-sonnet-4-6',
        });
        await persistToolExecPending(engine, ctx.id, 1, 0, `call_adopt_${settleTo}`, 'search_notes', { q: 'acme-example' });

        const staleMessages = await loadPriorMessages(engine, ctx.id);
        const staleTools = await loadPriorTools(engine, ctx.id);

        if (settleTo === 'complete') {
          await persistToolExecComplete(engine, ctx.id, 1, 0, `call_adopt_${settleTo}`, { hits: ['adopted'] });
        } else {
          await persistToolExecFailed(engine, ctx.id, 1, 0, `call_adopt_${settleTo}`, 'search_notes', { q: 'acme-example' }, 'adopted-error');
        }

        let runs = 0;
        const res = await reconcileGatewayReplay({
          engine,
          jobId: ctx.id,
          priorMessages: staleMessages,
          priorTools: staleTools,
          toolDefs: [{
            name: 'search_notes',
            description: 'Idempotent search',
            input_schema: { type: 'object' },
            idempotent: true,
            async execute() { runs += 1; return { hits: ['should-not-run'] }; },
          }],
          signal: new AbortController().signal,
          jobDeadlineAtMs: Date.now() + 30_000,
          tracker: new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG),
        });

        expect(runs).toBe(0);
        const blocks = res.chatMessages[2]!.content as Array<Record<string, unknown>>;
        if (settleTo === 'complete') {
          expect(blocks[0]!.output).toEqual({ hits: ['adopted'] });
          expect(blocks[0]!.isError).toBeUndefined();
        } else {
          expect(blocks[0]!.output).toBe('adopted-error');
          expect(blocks[0]!.isError).toBe(true);
        }
      }
    });

    test('#12092: concurrent oneshot skip rejects when another attempt already banked ordinal 0', async () => {
      const suffix = 'skip01';
      const data: SubagentHandlerData = {
        prompt: 'Synthesize notes for acme-example',
        allowed_slug_prefixes: ['wiki/personal/reflections/*'],
        oneshot_slug_suffix: suffix,
        mode: 'oneshot',
        require_writes: true,
      };
      const ctx = await makeJobCtx(engine, data as unknown as Record<string, unknown>);
      const slug = `wiki/personal/reflections/2026-12-17-note-${suffix}`;
      const planJson = JSON.stringify({
        pages: [{ slug, title: 'Note', type: 'note', body: 'About [[alice-example]].' }],
        skipped: false,
        skip_reason: null,
      });
      const skipJson = JSON.stringify({ pages: [], skipped: true, skip_reason: 'nothing notable' });

      const putPageTool: ToolDef = {
        name: 'brain_put_page',
        description: 'Put page stub',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute(input: unknown) {
          return { slug: String((input as Record<string, unknown>).slug ?? ''), ok: true };
        },
      };

      const barrier = makeBarrier(2);
      const makeArgs = (text: string): OneshotArgs => ({
        engine,
        ctx,
        data,
        model: 'anthropic:claude-sonnet-4-6',
        maxOutputTokens: 4096,
        putPageTool,
        leaseKey: 'anthropic:messages',
        maxConcurrent: 32,
        leaseTtlMs: 120_000,
        _chat: makeOneshotChatStub(text, barrier),
      });

      const settled = await Promise.allSettled([
        runSubagentOneshot(makeArgs(planJson)),
        runSubagentOneshot(makeArgs(skipJson)),
      ]);
      expect(settled.filter(s => s.status === 'fulfilled')).toHaveLength(1);
      expect(settled.filter(s => s.status === 'rejected')).toHaveLength(1);

      const ledger = await loadPriorTools(engine, ctx.id);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.status).toBe('complete');
    });

    test('#12092 + #12094: live gateway tool callbacks stop on concurrent claim and honor settled completion on failure', async () => {
      await engine.setConfig('agent.use_gateway_loop', 'true');
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        expansion_model: 'anthropic:claude-haiku-4-5',
        env: { ANTHROPIC_API_KEY: 'stub', OPENAI_API_KEY: 'stub' },
      });
      try {
        // (a) Concurrent claim by reconcileGatewayReplay (gbrain_tool_use_id=NULL) blocks live worker before dispatch.
        const ctx1 = await makeJobCtx(engine, { prompt: 'live-vs-replay-claim', model: 'anthropic:claude-sonnet-4-6' });
        let countRuns = 0;
        let turn1Calls = 0;
        __setChatTransportForTests(async () => {
          turn1Calls += 1;
          if (turn1Calls === 1) {
            // Simulate a reclaiming replay worker claiming ordinal 0 right before onToolCallStart runs.
            await persistToolExecPending(engine, ctx1.id, 1, 0, 'tc_live_1', 'count_once', { x: 1 });
            return {
              text: '',
              blocks: [{ type: 'tool-call', toolCallId: 'tc_live_1', toolName: 'count_once', input: { x: 1 } } as ChatBlock],
              stopReason: 'tool_calls',
              usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          }
          return {
            text: 'done',
            blocks: [{ type: 'text', text: 'done' } as ChatBlock],
            stopReason: 'end',
            usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
            model: 'anthropic:claude-sonnet-4-6',
            providerId: 'anthropic',
          };
        });
        const handler1 = makeSubagentHandler({
          engine,
          config: {} as any,
          toolRegistry: [{
            name: 'count_once',
            description: 'Non-idempotent counter',
            input_schema: { type: 'object' },
            idempotent: false,
            async execute() { countRuns += 1; return { ran: countRuns }; },
          }],
          makeAnthropic: () => ({ messages: { create: async () => { throw new Error('unused'); } } }) as any,
        });
        await expect(handler1(ctx1)).rejects.toThrow(/concurrent tool execution conflict/);
        expect(countRuns).toBe(0);

        // (b) Live worker fails after another worker settled complete: ledger stays complete & transcript has committed output.
        const ctx2 = await makeJobCtx(engine, { prompt: 'live-stale-fail', model: 'anthropic:claude-sonnet-4-6' });
        let turn2Calls = 0;
        const committed = { ok: true, winner: 'replay-worker' };
        __setChatTransportForTests(async () => {
          turn2Calls += 1;
          if (turn2Calls === 1) {
            return {
              text: '',
              blocks: [{ type: 'tool-call', toolCallId: 'tc_live_2', toolName: 'probe', input: { q: 'a' } } as ChatBlock],
              stopReason: 'tool_calls',
              usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          }
          return {
            text: 'final answer',
            blocks: [{ type: 'text', text: 'final answer' } as ChatBlock],
            stopReason: 'end',
            usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
            model: 'anthropic:claude-sonnet-4-6',
            providerId: 'anthropic',
          };
        });
        const handler2 = makeSubagentHandler({
          engine,
          config: {} as any,
          toolRegistry: [{
            name: 'probe',
            description: 'Idempotent probe',
            input_schema: { type: 'object' },
            idempotent: true,
            async execute() {
              await persistToolExecComplete(engine, ctx2.id, 1, 0, 'tc_live_2', committed);
              throw new Error('stale live worker failure');
            },
          }],
          makeAnthropic: () => ({ messages: { create: async () => { throw new Error('unused'); } } }) as any,
        });
        const out = await handler2(ctx2);
        expect(out.stop_reason).toBe('end_turn');
        const ledger2 = await loadPriorTools(engine, ctx2.id);
        expect(ledger2[0]!.status).toBe('complete');
        expect(ledger2[0]!.output).toEqual(committed);
        expect(ledger2[0]!.error).toBeNull();
        const msgs2 = await loadPriorMessages(engine, ctx2.id);
        const toolResultBlock = msgs2[2]!.content_blocks[0] as unknown as Record<string, unknown>;
        expect(toolResultBlock.output).toEqual(committed);
        expect(toolResultBlock.isError).toBeUndefined();
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    });

    test('#12092: gateway onToolCallStart rejects settled legacy: oneshot row instead of adopting it', async () => {
      const ctx = await makeJobCtx(engine, {
        prompt: 'Write a note for acme-example.',
        model: 'anthropic:claude-sonnet-4-6',
      });
      await persistToolExecPending(engine, ctx.id, 1, 0, `${ONESHOT_TOOL_USE_ID_PREFIX}workera1-p0`, 'brain_put_page', { slug: 'notes/other-page' });
      await persistToolExecComplete(engine, ctx.id, 1, 0, `${ONESHOT_TOOL_USE_ID_PREFIX}workera1-p0`, { slug: 'notes/other-page', saved: true });

      await engine.setConfig('agent.use_gateway_loop', 'true');
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        expansion_model: 'anthropic:claude-haiku-4-5',
        env: { ANTHROPIC_API_KEY: 'stub', OPENAI_API_KEY: 'stub' },
      });
      let toolCalls = 0;
      __setChatTransportForTests(async () => ({
        text: '',
        blocks: [{ type: 'tool-call', toolCallId: 'tc_fallback_0', toolName: 'brain_put_page', input: { slug: 'notes/acme-example', body: 'hi' } } as ChatBlock],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        stopReason: 'tool_calls',
        model: 'anthropic:claude-sonnet-4-6',
        providerId: 'anthropic',
      }));
      try {
        const handler = makeSubagentHandler({
          engine,
          config: {} as any,
          toolRegistry: [{
            name: 'brain_put_page',
            description: 'put page',
            input_schema: { type: 'object', properties: {} },
            idempotent: true,
            async execute() { toolCalls++; return { ok: true }; },
          }],
          makeAnthropic: () => ({ messages: { create: async () => { throw new Error('unused'); } } }) as any,
        });
        await expect(handler(ctx)).rejects.toThrow(/concurrent tool execution conflict/i);
        expect(toolCalls).toBe(0);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    });

    test('#12092: oneshot fallback aborts when a concurrent worker banked a oneshot plan mid-call', async () => {
      const ctx = await makeJobCtx(engine, {
        prompt: 'Write a note for acme-example.',
        model: 'anthropic:claude-sonnet-4-6',
        mode: 'oneshot',
        allowed_slug_prefixes: ['notes/'],
      });
      let gatewayCalled = 0;
      let toolCalls = 0;
      await engine.setConfig('agent.use_gateway_loop', 'true');
      configureGateway({
        chat_model: 'anthropic:claude-sonnet-4-6',
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        expansion_model: 'anthropic:claude-haiku-4-5',
        env: { ANTHROPIC_API_KEY: 'stub', OPENAI_API_KEY: 'stub' },
      });
      __setChatTransportForTests(async () => {
        gatewayCalled++;
        return {
          text: 'fallback should never run',
          blocks: [{ type: 'text', text: 'fallback should never run' } as ChatBlock],
          usage: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
          stopReason: 'end',
          model: 'anthropic:claude-sonnet-4-6',
          providerId: 'anthropic',
        };
      });
      try {
        const handler = makeSubagentHandler({
          engine,
          config: {} as any,
          toolRegistry: [{
            name: 'brain_put_page',
            description: 'put page',
            input_schema: { type: 'object', properties: {} },
            idempotent: true,
            async execute() { toolCalls++; return { ok: true }; },
          }],
          _chat: async () => {
            await persistToolExecPending(engine, ctx.id, 1, 0, `${ONESHOT_TOOL_USE_ID_PREFIX}workera2-p0`, 'brain_put_page', { slug: 'notes/acme-example' });
            return {
              text: '{not valid json',
              blocks: [{ type: 'text', text: '{not valid json' } as ChatBlock],
              usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
              stopReason: 'end',
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          },
          makeAnthropic: () => ({ messages: { create: async () => { throw new Error('unused'); } } }) as any,
        });
        await expect(handler(ctx)).rejects.toThrow(/concurrent oneshot plan already banked/i);
        expect(gatewayCalled).toBe(0);
        expect(toolCalls).toBe(0);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    });

    test('loadPriorToolsV2 preserves JSON-looking string outputs without type coercion', async () => {
      const ctx = await makeJobCtx(engine);
      await persistToolExecPending(engine, ctx.id, 1, 0, 'toolu_str_1', 'echo', { v: '123' });
      await persistToolExecComplete(engine, ctx.id, 1, 0, 'toolu_str_1', JSON.stringify('123'));
      const rows = await loadPriorToolsV2(engine, ctx.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.output).toBe('123');
      expect(typeof rows[0]!.output).toBe('string');
    });

    if (backend === 'postgres') {
      test('#12094 (PG16 Read Committed EPQ): concurrent complete vs failed never downgrades settled row', async () => {
        const ctx = await makeJobCtx(engine);
        await persistToolExecPending(engine, ctx.id, 1, 0, 'epq_id', 'probe', { q: 'epq' });

        let releaseComplete!: () => void;
        let completeLocked!: () => void;
        const lockedReady = new Promise<void>(r => { completeLocked = r; });
        const holdLock = new Promise<void>(r => { releaseComplete = r; });

        const completeTx = engine.transaction(async (tx) => {
          await persistToolExecComplete(tx, ctx.id, 1, 0, 'epq_id', { winner: 'pg16-tx' });
          completeLocked();
          await holdLock;
        });

        await lockedReady;
        // Start persistToolExecFailed while completeTx holds the uncommitted row lock.
        const failedPromise = persistToolExecFailed(engine, ctx.id, 1, 0, 'epq_id', 'probe', { q: 'epq' }, 'late-epq-error');
        // Deterministically wait until Postgres reports the second session blocked on completeTx's lock.
        const waitDeadline = Date.now() + 5_000;
        let sawLockWait = false;
        while (Date.now() < waitDeadline) {
          const waiting = await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`,
          );
          if ((waiting[0]?.n ?? 0) > 0) {
            sawLockWait = true;
            break;
          }
          await new Promise(r => setTimeout(r, 10));
        }
        expect(sawLockWait).toBe(true);
        releaseComplete();

        const [, failedRes] = await Promise.all([completeTx, failedPromise]);
        expect(failedRes.applied).toBe(false);
        expect(failedRes.status).toBe('complete');
        expect(failedRes.output).toEqual({ winner: 'pg16-tx' });
        expect(failedRes.error).toBeNull();

        const ledger = await loadPriorTools(engine, ctx.id);
        expect(ledger).toHaveLength(1);
        expect(ledger[0]!.status).toBe('complete');
        expect(ledger[0]!.output).toEqual({ winner: 'pg16-tx' });
        expect(ledger[0]!.error).toBeNull();
      });
    }
  });
}
