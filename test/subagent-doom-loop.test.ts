/**
 * Red-first unit + integration tests for PR 1: Per-subagent 10-call
 * sliding-window DoomLoopTracker (GST-5462 / sb2-07 A1 B1 E1).
 *
 * Covers:
 *  1. Pure tracker: config validation, remote authority clamp, canonical
 *     fingerprinting, 1e-4 float quantization, selective request_id stripping,
 *     256 KiB oversize ineligibility, read_budget_exhausted normalization,
 *     progress reset preserving 10-slot clock, 2-call ping-pong, B1 write
 *     nudge-only vs B2 write hard-stop, poll-tool exemption, stack-vs-message
 *     error normalization, intra-turn burst semantics.
 *  2. Outbound wire warning proof on BOTH Gateway (toModelMessages) and Direct
 *     Anthropic (anthroMessages) while DB subagent_tool_executions stays raw.
 *  3. Crash-replay durability matrix (a)-(e): post-5th-settlement crash before
 *     user turn, post-stop-marker crash before job completion (incl. capability
 *     gate), mid-round crash after call #3 warning (no duplicate warn), legacy
 *     ordinal=NULL + repeating toolu_01 + gateway unknown-tool calls with no
 *     DB row, and frozen config snapshot across mid-job config edits.
 *  4. Accounting, authority, privacy, audit JSONL sanitization, and skillopt
 *     unsteered default.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { makeSubagentHandler, type MessagesClient } from '../src/core/minions/handlers/subagent.ts';
import { UnrecoverableError, type MinionJobContext, type ToolDef } from '../src/core/minions/types.ts';
import { readSubagentAuditForJob } from '../src/core/minions/handlers/subagent-audit.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { currentDelegationGrant, DelegationDeniedError, submissionSnapshot } from '../src/core/minions/delegated-policy.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { acquireLease, RateLeaseUnavailableError } from '../src/core/minions/rate-leases.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  resetGateway,
  toModelMessages,
  toolLoop,
  type ChatBlock,
  type ChatMessage,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import {
  DEFAULT_DOOM_LOOP_CONFIG,
  DoomLoopTracker,
  attachLoopWarningToAnthropicContent,
  attachLoopWarningToGatewayOutput,
  computeTargetKey,
  stripLoopWarningFromTranscriptOutput,
  findTerminalDoomLoopStop,
  isDoomLoopStopBlock,
  normalizeErrorOutcome,
  resolveDoomLoopConfig,
  sanitizeAuditToolName,
} from '../src/core/minions/doom-loop.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM subagent_tool_executions');
  await engine.executeRaw('DELETE FROM subagent_messages');
  await engine.executeRaw('DELETE FROM subagent_rate_leases');
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = 'client-acme-example'`);
  await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'agent.%' OR key LIKE 'models.%'`);
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

// ── Test helpers ────────────────────────────────────────────

type FakeResponse = Partial<Anthropic.Message> & { content: Anthropic.Message['content'] };

class FakeMessagesClient implements MessagesClient {
  public calls: Array<{ params: Anthropic.MessageCreateParamsNonStreaming; messagesSnapshot: unknown[] }> = [];
  private idx = 0;
  constructor(private readonly script: FakeResponse[]) {}
  async create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
    this.calls.push({
      params,
      messagesSnapshot: JSON.parse(JSON.stringify(params.messages)),
    });
    const next = this.script[this.idx++];
    if (!next) throw new Error(`FakeMessagesClient ran out of responses at call ${this.idx}`);
    return {
      id: `msg_test_${this.idx}`,
      type: 'message',
      role: 'assistant',
      model: params.model,
      stop_reason: next.stop_reason ?? 'tool_use',
      stop_sequence: null,
      usage: next.usage ?? { input_tokens: 100, output_tokens: 25 } as Anthropic.Usage,
      content: next.content,
    } as Anthropic.Message;
  }
}

async function makeCtx(data: Record<string, unknown>, opts: { delegatedClientId?: string } = {}): Promise<MinionJobContext> {
  const job = await queue.add('subagent', data, {}, { allowProtectedSubmit: true });
  return {
    id: job.id,
    name: 'subagent',
    data: { ...data, ...(opts.delegatedClientId ? { __owner_client_id: opts.delegatedClientId } : {}) },
    attempts_made: 0,
    idempotency_key: null,
    signal: new AbortController().signal,
    shutdownSignal: new AbortController().signal,
    deadlineAtMs: null,
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: async () => {},
    isActive: async () => true,
    readInbox: async () => [],
  };
}

function makeGatewayMock(script: Array<(messages: ChatMessage[]) => ChatResult>) {
  const capturedModelMessages: unknown[][] = [];
  let idx = 0;
  configureGateway({ env: { OPENAI_API_KEY: 'test-key-synthetic' } });
  __setChatTransportForTests(async (opts) => {
    const msgs = opts.messages ?? [];
    capturedModelMessages.push(JSON.parse(JSON.stringify(toModelMessages(msgs))));
    const fn = script[idx++];
    if (!fn) throw new Error(`Gateway mock exhausted at call ${idx}`);
    return fn(msgs);
  });
  return { capturedModelMessages, callCount: () => idx };
}

// ── 1. Pure DoomLoopTracker & Config Unit Tests ─────────────

describe('DoomLoopTracker config, authority clamp, and fingerprinting', () => {
  test('config keys are registered in KNOWN_CONFIG_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS).toContain('agent.doom_loop.enabled');
    expect(KNOWN_CONFIG_KEYS).toContain('agent.doom_loop.window');
    expect(KNOWN_CONFIG_KEYS).toContain('agent.doom_loop.warn');
    expect(KNOWN_CONFIG_KEYS).toContain('agent.doom_loop.stop');
  });

  test('defaults follow A1/B1 and invalid config falls back safely', () => {
    const def = resolveDoomLoopConfig({}, undefined, false);
    expect(def).toEqual(DEFAULT_DOOM_LOOP_CONFIG);
    expect(def).toEqual({
      version: 1,
      enabled: true,
      windowSize: 10,
      warnAt: 3,
      stopAt: 5,
      stopOnReads: true,
      stopOnWrites: false,
    });

    // Invalid triples: warn >= stop, warn <= 1, stop > window, window > 50, NaN
    expect(resolveDoomLoopConfig({ warn: '5', stop: '5', window: '10' }, undefined, false)).toMatchObject({
      windowSize: 10, warnAt: 3, stopAt: 5,
    });
    expect(resolveDoomLoopConfig({ warn: '1', stop: '4', window: '10' }, undefined, false)).toMatchObject({
      windowSize: 10, warnAt: 3, stopAt: 5,
    });
    expect(resolveDoomLoopConfig({ warn: '3', stop: '5', window: '51' }, undefined, false)).toMatchObject({
      windowSize: 10, warnAt: 3, stopAt: 5,
    });
    expect(resolveDoomLoopConfig({ enabled: 'off' }, undefined, false).enabled).toBe(false);
    expect(resolveDoomLoopConfig({ warn: '2', stop: '4', window: '12' }, undefined, false)).toMatchObject({
      windowSize: 12, warnAt: 2, stopAt: 4,
    });
  });

  test('remote authority clamp prevents disabling or loosening operator thresholds', () => {
    const operatorRaw = { enabled: 'true', window: '10', warn: '3', stop: '5' };
    // Remote attempt to disable or loosen is rejected/clamped
    const clamped = resolveDoomLoopConfig(
      operatorRaw,
      { enabled: false, windowSize: 4, warnAt: 4, stopAt: 9, stopOnReads: false },
      true,
    );
    expect(clamped.enabled).toBe(true);
    expect(clamped.windowSize).toBe(10);
    expect(clamped.warnAt).toBe(3);
    expect(clamped.stopAt).toBe(5);
    expect(clamped.stopOnReads).toBe(true);

    // Remote tightening is allowed
    const tightened = resolveDoomLoopConfig(
      operatorRaw,
      { windowSize: 15, warnAt: 2, stopAt: 4, stopOnWrites: true },
      true,
    );
    expect(tightened).toMatchObject({
      enabled: true,
      windowSize: 15,
      warnAt: 2,
      stopAt: 4,
      stopOnReads: true,
      stopOnWrites: true,
    });
  });

  test('2-call ping-pong A, B, A, B, A, B, A, B, A warns at call 5 and stops at call 9', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page']));
    const actions: Array<{ call: number; action: string }> = [];
    for (let i = 1; i <= 9; i++) {
      const slug = i % 2 === 1 ? 'notes/alpha-example' : 'notes/beta-example';
      const d = tracker.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_get_page',
        input: { slug },
        output: { slug, content: `static-${slug}` },
        isError: false,
      });
      actions.push({ call: i, action: d.action });
    }
    expect(actions[4]).toEqual({ call: 5, action: 'warn' });
    expect(actions[5]).toEqual({ call: 6, action: 'warn' });
    expect(actions[8]).toEqual({ call: 9, action: 'stop' });
  });

  test('progress reset clears prior hits and warn flag while preserving 10-slot clock', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page', 'brain_put_page']));
    const getInput = { slug: 'notes/alpha-example' };

    // 3 identical reads -> warn on call 3
    expect(tracker.record({ messageIdx: 1, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r1' }, isError: false }).action).toBe('none');
    expect(tracker.record({ messageIdx: 3, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r1' }, isError: false }).action).toBe('none');
    expect(tracker.record({ messageIdx: 5, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r1' }, isError: false }).action).toBe('warn');

    // Write updates the page
    expect(tracker.record({ messageIdx: 7, ordinal: 0, toolName: 'brain_put_page', input: { slug: 'notes/alpha-example', content: 'v2' }, output: { status: 'ok', rev: 'r2' }, isError: false }).action).toBe('none');

    // Read returns changed rev -> resets prior target hits and warn flag, keeps clock length
    expect(tracker.record({ messageIdx: 9, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r2' }, isError: false }).action).toBe('none');
    expect(tracker.windowLength).toBe(5); // clock NOT compacted!

    // 2 more reads of r2 -> fresh warn at 3rd r2 (NOT stop at 5!)
    expect(tracker.record({ messageIdx: 11, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r2' }, isError: false }).action).toBe('none');
    expect(tracker.record({ messageIdx: 13, ordinal: 0, toolName: 'brain_get_page', input: getInput, output: { rev: 'r2' }, isError: false }).action).toBe('warn');
  });

  test('distinct put_page calls never trip; identical successful writes warn at 3 under B1 without hard-stopping', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_put_page']));
    for (let i = 0; i < 8; i++) {
      const d = tracker.record({
        messageIdx: i * 2 + 1,
        ordinal: 0,
        toolName: 'brain_put_page',
        input: { slug: `notes/page-${i}-example`, content: `body ${i}` },
        output: { status: 'ok', slug: `notes/page-${i}-example` },
        isError: false,
      });
      expect(d.action).toBe('none');
    }

    // Identical staged writes under B1 (stopOnWrites: false): warn at 3, never hard-stop at 5/6
    const b1 = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_put_page']));
    const results: string[] = [];
    for (let i = 1; i <= 6; i++) {
      results.push(b1.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_put_page',
        input: { slug: 'notes/staged-example', content: 'same', request_id: `00000000-0000-4000-8000-00000000000${i}` },
        output: { status: 'staged', slug: 'notes/staged-example' },
        isError: false,
      }).action);
    }
    expect(results).toEqual(['none', 'none', 'warn', 'none', 'none', 'none']);

    // Under B2 (stopOnWrites: true), identical writes DO stop at 5
    const b2 = new DoomLoopTracker({ ...DEFAULT_DOOM_LOOP_CONFIG, stopOnWrites: true }, new Set(['brain_put_page']));
    let stoppedAt = -1;
    for (let i = 1; i <= 6; i++) {
      const d = b2.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_put_page',
        input: { slug: 'notes/staged-example', content: 'same' },
        output: { status: 'staged', slug: 'notes/staged-example' },
        isError: false,
      });
      if (d.action === 'stop') { stoppedAt = i; break; }
    }
    expect(stoppedAt).toBe(5);
  });

  test('failing put_page retries with fresh request_id UUIDs are caught; get_write_request retains request_id and is poll-exempt', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_put_page', 'get_write_request']));
    const actions: string[] = [];
    for (let i = 1; i <= 5; i++) {
      actions.push(tracker.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_put_page',
        input: { slug: 'notes/blocked-example', content: 'x', request_id: `aaaa1111-bbbb-4ccc-8ddd-eeeeffff000${i}` },
        output: { status: 'error', error: 'namespace violation' },
        isError: false, // putPageRejection classifies as error!
      }).action);
    }
    expect(actions).toEqual(['none', 'none', 'warn', 'none', 'stop']);

    // get_write_request with distinct request_ids never matches, and same request_id is poll-exempt from hard-stop
    const pollTracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['get_write_request']));
    for (let i = 1; i <= 6; i++) {
      const d = pollTracker.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'get_write_request',
        input: { request_id: `req-${i}` },
        output: { state: 'running' },
        isError: false,
      });
      expect(d.action).toBe('none');
    }
    for (let i = 1; i <= 6; i++) {
      const d = pollTracker.record({
        messageIdx: (i + 10) * 2 - 1,
        ordinal: 0,
        toolName: 'get_write_request',
        input: { request_id: 'same-req-1' },
        output: { state: 'running' },
        isError: false,
      });
      expect(d.action).not.toBe('stop');
    }
  });

  test('1e-6 float noise quantizes to 1e-4 and volatile timing keys are stripped', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_search']));
    const scores = [0.8123451, 0.8123459, 0.8123452, 0.8123458, 0.8123454];
    const actions: string[] = [];
    for (let i = 0; i < 5; i++) {
      actions.push(tracker.record({
        messageIdx: i * 2 + 1,
        ordinal: 0,
        toolName: 'brain_search',
        input: { query: 'acme-example' },
        output: {
          results: [{ slug: 'companies/acme-example', score: scores[i] }],
          ms_elapsed: 10 + i * 7,
          duration_ms: 12 + i * 5,
          request_id: `req-${i}`,
          timings: { embed_ms: i },
        },
        isError: false,
      }).action);
    }
    expect(actions).toEqual(['none', 'none', 'warn', 'none', 'stop']);
  });

  test('oversize >256 KiB payload is ineligible for hard-stop (no prefix collision)', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page']));
    const bigPrefix = 'A'.repeat(270 * 1024);
    for (let i = 1; i <= 6; i++) {
      const d = tracker.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_get_page',
        input: { slug: 'notes/huge-example' },
        output: { slug: 'notes/huge-example', content: bigPrefix + `-tail-${i}` },
        isError: false,
      });
      expect(d.action).toBe('none');
    }
    expect(tracker.windowLength).toBe(6);
  });

  test('read_budget_exhausted normalizes on slug + revision while preserving summary', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page']));
    const actions: string[] = [];
    for (let i = 1; i <= 5; i++) {
      actions.push(tracker.record({
        messageIdx: i * 2 - 1,
        ordinal: 0,
        toolName: 'brain_get_page',
        input: { slug: 'notes/large-example' },
        output: {
          slug: 'notes/large-example',
          revision: 'rev-1',
          truncated: true,
          code: 'read_budget_exhausted',
          read_budget: { limit_bytes: 1000, used_bytes: 900 + i * 10, page_bytes: 5000 },
          excerpt: `excerpt-${i}`,
        },
        isError: false,
      }).action);
    }
    expect(actions).toEqual(['none', 'none', 'warn', 'none', 'stop']);
  });

  test('legacy stack trace and gateway error message normalize identically', () => {
    const legacyErr = `OperationError: Page "notes/missing-example" not found (request_id=98765 at 2026-12-07T08:00:00.123Z, id=123e4567-e89b-12d3-a456-426614174000)\n    at getPage (/workspace/gbrain/src/core/ops/pages.ts:42:11)`;
    const gatewayErr = `Page "notes/missing-example" not found (request_id=11111 at 2026-12-07T09:15:30Z, id=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee)`;
    expect(normalizeErrorOutcome(legacyErr)).toBe(normalizeErrorOutcome(gatewayErr));
  });

  test('sanitizeAuditToolName maps unregistered tool names to unknown', () => {
    const reg = new Set(['brain_get_page', 'brain_put_page']);
    expect(sanitizeAuditToolName('brain_get_page', reg)).toBe('brain_get_page');
    expect(sanitizeAuditToolName('secret_invented_tool_alice_example', reg)).toBe('unknown');
  });

  test('gateway warning attachment survives toModelMessages verbatim for object, array, string, and error', () => {
    const warn = '[system] Loop warning: repeated 3 times.';
    const objOut = attachLoopWarningToGatewayOutput({ slug: 'a' }, false, warn);
    const arrOut = attachLoopWarningToGatewayOutput(['x'], false, warn);
    const strOut = attachLoopWarningToGatewayOutput('plain', false, warn);
    const errOut = attachLoopWarningToGatewayOutput('boom', true, warn);

    const modelMsgs = toModelMessages([
      {
        role: 'user',
        content: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 't', output: objOut },
          { type: 'tool-result', toolCallId: 'c2', toolName: 't', output: arrOut },
          { type: 'tool-result', toolCallId: 'c3', toolName: 't', output: strOut },
          { type: 'tool-result', toolCallId: 'c4', toolName: 't', output: errOut, isError: true },
        ],
      },
    ]) as Array<{ role: string; content: Array<{ output: { type: string; value: unknown } }> }>;

    expect(modelMsgs[0]!.role).toBe('tool');
    expect(JSON.stringify(modelMsgs[0]!.content[0]!.output)).toContain(warn);
    expect(JSON.stringify(modelMsgs[0]!.content[1]!.output)).toContain(warn);
    expect(JSON.stringify(modelMsgs[0]!.content[2]!.output)).toContain(warn);
    expect(JSON.stringify(modelMsgs[0]!.content[3]!.output)).toContain(warn);
    expect(attachLoopWarningToAnthropicContent('raw', warn)).toContain(warn);
  });
});

// ── 2. Outbound Wire Warning Proof (Direct Anthropic & Gateway) ─────────

describe('Outbound wire warning proof & raw DB ledger preservation', () => {
  test('Direct Anthropic: warning survives in outbound anthroMessages while DB output stays raw', async () => {
    const tool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read a page',
      input_schema: { type: 'object', properties: { slug: { type: 'string' } } },
      idempotent: true,
      async execute(input: any) {
        return { slug: input.slug, content: 'unchanged body' };
      },
    };
    const client = new FakeMessagesClient([
      { content: [{ type: 'tool_use', id: 'tu_1', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_2', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_3', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_4', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_5', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
      { content: [{ type: 'text', text: 'must never be called' }] as any, stop_reason: 'end_turn' },
    ]);

    const handler = makeSubagentHandler({ engine, client, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'read notes/a-example' });
    const result = await handler(ctx);

    expect(result.stop_reason).toBe('doom_loop');
    expect(result.turns_count).toBe(5);
    expect(client.calls.length).toBe(5);
    expect(result.doom_loop).toMatchObject({
      tool_name: 'brain_get_page',
      kind: 'read',
      count: 5,
      window_size: 10,
      burst: false,
    });

    // Turn 4 outbound wire payload (calls[3]) must carry the call-#3 warning inside tool_result
    const turn4Msgs = client.calls[3]!.messagesSnapshot as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const lastUser = turn4Msgs[turn4Msgs.length - 1]!;
    expect(lastUser.role).toBe('user');
    const tr = lastUser.content.find(b => b.type === 'tool_result')!;
    expect(String(tr.content)).toContain('[system] Loop warning:');
    // Server-owned config/stop blocks must NEVER leak onto outbound wire
    expect(JSON.stringify(turn4Msgs)).not.toContain('gbrain_doom_loop_config');
    expect(JSON.stringify(turn4Msgs)).not.toContain('gbrain_doom_loop_stop');
    // No consecutive user messages
    for (let i = 1; i < turn4Msgs.length; i++) {
      expect(turn4Msgs[i]!.role === 'user' && turn4Msgs[i - 1]!.role === 'user').toBe(false);
    }

    // DB ledger rows must remain RAW and UNMUTATED
    const execRows = await engine.executeRaw<{ output: unknown }>(
      'SELECT output FROM subagent_tool_executions WHERE job_id = $1 ORDER BY id', [ctx.id],
    );
    expect(execRows.length).toBe(5);
    for (const r of execRows) {
      const parsed = typeof r.output === 'string' ? JSON.parse(r.output) : r.output;
      expect(parsed).toEqual({ slug: 'notes/a-example', content: 'unchanged body' });
      expect(JSON.stringify(parsed)).not.toContain('Loop warning');
    }
  });

  test('Gateway path: warning survives toModelMessages() while DB output stays raw', async () => {
    await engine.setConfig('agent.use_gateway_loop', 'true');
    const tool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read a page',
      input_schema: { type: 'object', properties: { slug: { type: 'string' } } },
      idempotent: true,
      async execute(input: any) {
        return { slug: input.slug, content: 'unchanged gateway body' };
      },
    };
    const mkTurn = (id: string): ChatResult => ({
      text: '',
      blocks: [{ type: 'tool-call', toolCallId: id, toolName: 'brain_get_page', input: { slug: 'notes/gw-example' } }],
      stopReason: 'tool_calls',
      usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'openai:gpt-4o',
      providerId: 'openai',
    });
    const mock = makeGatewayMock([
      () => mkTurn('c1'),
      () => mkTurn('c2'),
      () => mkTurn('c3'),
      () => mkTurn('c4'),
      () => mkTurn('c5'),
      () => { throw new Error('provider must not be called on turn 6'); },
    ]);

    const handler = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'read gw', model: 'openai:gpt-4o' });
    const result = await handler(ctx);

    expect(result.stop_reason).toBe('doom_loop');
    expect(result.turns_count).toBe(5);
    expect(mock.callCount()).toBe(5);
    expect(result.doom_loop).toMatchObject({
      tool_name: 'brain_get_page',
      kind: 'read',
      count: 5,
      window_size: 10,
      burst: false,
    });

    // Turn 4 outbound toModelMessages() payload MUST include _gbrain_loop_warning inside role:'tool'
    const turn4Wire = mock.capturedModelMessages[3]!;
    const toolMsgs = (turn4Wire as Array<{ role: string; content: unknown }>).filter(m => m.role === 'tool');
    expect(toolMsgs.length).toBe(3);
    expect(JSON.stringify(toolMsgs[2])).toContain('_gbrain_loop_warning');
    expect(JSON.stringify(toolMsgs[2])).toContain('[system] Loop warning:');
    expect(JSON.stringify(turn4Wire)).not.toContain('gbrain_doom_loop_config');

    // DB output stays raw/unmutated
    const execRows = await engine.executeRaw<{ output: unknown }>(
      'SELECT output FROM subagent_tool_executions WHERE job_id = $1 ORDER BY id', [ctx.id],
    );
    expect(execRows.length).toBe(5);
    for (const r of execRows) {
      const parsed = typeof r.output === 'string' ? JSON.parse(r.output) : r.output;
      expect(parsed).toEqual({ slug: 'notes/gw-example', content: 'unchanged gateway body' });
    }
  });
});

// ── 3. Crash-Replay Durability Matrix (a)-(e) ───────────────

describe('Crash-replay durability matrix (Direct & Gateway)', () => {
  test('(a) crash after 5th settlement before closing user turn: 0 suffix writes executed, balanced skipped results + stop marker persisted (Direct)', async () => {
    let putCalls = 0;
    const getTool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { throw new OperationError('not_found', 'page missing'); },
    };
    const putTool: ToolDef = {
      name: 'brain_put_page',
      description: 'Write',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { putCalls++; return { status: 'ok' }; },
    };

    const ctx = await makeCtx({ prompt: 'burst crash test' });
    // Pre-seed: user seed (idx 0) + assistant burst turn (idx 1) with 6 tool calls:
    // ordinals 0..4 are identical failing brain_get_page (already settled failed!),
    // ordinal 5 is unsettled brain_put_page (suffix write that MUST NEVER RUN).
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::text::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'burst crash test' }])],
    );
    const assistantBlocks = [
      ...Array.from({ length: 5 }, (_, i) => ({ type: 'tool_use', id: `tu_${i}`, name: 'brain_get_page', input: { slug: 'notes/missing-example' } })),
      { type: 'tool_use', id: 'tu_5', name: 'brain_put_page', input: { slug: 'notes/should-not-write-example', content: 'nope' } },
    ];
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, tokens_in, tokens_out, model)
       VALUES ($1, 1, 'assistant', $2::text::jsonb, 120, 30, 'claude-sonnet-5-5')`,
      [ctx.id, JSON.stringify(assistantBlocks)],
    );
    for (let i = 0; i < 5; i++) {
      await engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, error)
         VALUES ($1, 1, $2, $3, 'brain_get_page', $4::text::jsonb, 'failed', 'page missing')`,
        [ctx.id, i, `tu_${i}`, JSON.stringify({ slug: 'notes/missing-example' })],
      );
    }

    const client = new FakeMessagesClient([]); // 0 provider calls permitted!
    const handler = makeSubagentHandler({ engine, client, toolRegistry: [getTool, putTool] });
    const res = await handler(ctx);

    expect(res.stop_reason).toBe('doom_loop');
    expect(res.turns_count).toBe(1);
    expect(res.tokens).toEqual({ in: 120, out: 30, cache_read: 0, cache_create: 0 });
    expect(res.doom_loop).toMatchObject({ tool_name: 'brain_get_page', kind: 'error', count: 5, burst: true, ordinal: 4 });
    expect(putCalls).toBe(0);
    expect(client.calls.length).toBe(0);

    // Zero execution row for skipped suffix brain_put_page
    const putRows = await engine.executeRaw<{ id: number }>(
      `SELECT id FROM subagent_tool_executions WHERE job_id = $1 AND tool_name = 'brain_put_page'`, [ctx.id],
    );
    expect(putRows.length).toBe(0);

    // Persisted closing user turn idx 2 has 6 balanced tool_results + server-owned stop marker
    const msgRows = await engine.executeRaw<{ content_blocks: unknown }>(
      `SELECT content_blocks FROM subagent_messages WHERE job_id = $1 AND message_idx = 2`, [ctx.id],
    );
    expect(msgRows.length).toBe(1);
    const closingBlocks = (typeof msgRows[0]!.content_blocks === 'string'
      ? JSON.parse(msgRows[0]!.content_blocks as string)
      : msgRows[0]!.content_blocks) as Array<Record<string, unknown>>;
    const results = closingBlocks.filter(b => b.type === 'tool_result');
    expect(results.length).toBe(6);
    expect(results[5]!.tool_use_id).toBe('tu_5');
    expect(results[5]!.is_error).toBe(true);
    expect(String(results[5]!.content)).toContain('skipped');
    expect(closingBlocks.some(b => isDoomLoopStopBlock(b))).toBe(true);

    // (b) Crash AFTER closing user turn + stop marker persisted, BEFORE job completion:
    // Re-running handler makes 0 provider calls, 0 tool calls, returns identical result!
    const res2 = await handler(ctx);
    expect(res2).toEqual(res);
    expect(client.calls.length).toBe(0);
    expect(putCalls).toBe(0);
  });

  test('(a)+(b) Gateway crash after 5th settlement before closing user turn, then post-stop replay (incl. capability-gate resilience)', async () => {
    await engine.setConfig('agent.use_gateway_loop', 'true');
    let putCalls = 0;
    const getTool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { throw new Error('page missing'); },
    };
    const putTool: ToolDef = {
      name: 'brain_put_page',
      description: 'Write',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { putCalls++; return { status: 'ok' }; },
    };

    const ctx = await makeCtx({ prompt: 'gw burst crash', model: 'openai:gpt-4o' });
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::text::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'gw burst crash' }])],
    );
    const assistantBlocks: ChatBlock[] = [
      ...Array.from({ length: 5 }, (_, i) => ({ type: 'tool-call' as const, toolCallId: `c_${i}`, toolName: 'brain_get_page', input: { slug: 'notes/missing-example' } })),
      { type: 'tool-call', toolCallId: 'c_5', toolName: 'brain_put_page', input: { slug: 'notes/no-write-example', content: 'x' } },
    ];
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, tokens_in, tokens_out, model)
       VALUES ($1, 1, 'assistant', $2::text::jsonb, 200, 40, 'openai:gpt-4o')`,
      [ctx.id, JSON.stringify(assistantBlocks)],
    );
    for (let i = 0; i < 5; i++) {
      await engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, error, schema_version)
         VALUES ($1, 1, $2, $3, 'brain_get_page', $4::text::jsonb, 'failed', 'page missing', 2)`,
        [ctx.id, i, `c_${i}`, JSON.stringify({ slug: 'notes/missing-example' })],
      );
    }

    const mock = makeGatewayMock([]); // 0 provider calls permitted
    const handler = makeSubagentHandler({ engine, toolRegistry: [getTool, putTool] });
    const res1 = await handler(ctx);
    expect(res1.stop_reason).toBe('doom_loop');
    expect(res1.turns_count).toBe(1);
    expect(res1.tokens).toEqual({ in: 200, out: 40, cache_read: 0, cache_create: 0 });
    expect(putCalls).toBe(0);
    expect(mock.callCount()).toBe(0);

    // Repoint model to a tool-incapable model before post-stop resume -> must still return cleanly
    await engine.setConfig('models.subagent', 'nvidia:nvidia/nemotron-3-super-120b-a12b');
    const ctxNoModel = { ...ctx, data: { prompt: 'gw burst crash' } };
    const res2 = await handler(ctxNoModel);
    expect(res2).toEqual(res1);
    expect(mock.callCount()).toBe(0);
  });

  test('(c) mid-round crash after call #3 warning: resume does NOT emit duplicate warning', async () => {
    const tool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { slug: 'notes/a-example', content: 'same' }; },
    };
    const ctx = await makeCtx({ prompt: 'mid round crash' });
    // Pre-seed turns 1 & 2 (calls #1 and #2) completely closed, plus turn 3 (message_idx 5)
    // dangling with 2 calls: ordinal 0 (call #3, already settled!) and ordinal 1 (call #4, unsettled).
    const rows: Array<[number, string, unknown]> = [
      [0, 'user', [{ type: 'text', text: 'mid round crash' }]],
      [1, 'assistant', [{ type: 'tool_use', id: 'tu_1', name: 'brain_get_page', input: { slug: 'notes/a-example' } }]],
      [2, 'user', [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"slug":"notes/a-example","content":"same"}' }]],
      [3, 'assistant', [{ type: 'tool_use', id: 'tu_2', name: 'brain_get_page', input: { slug: 'notes/a-example' } }]],
      [4, 'user', [{ type: 'tool_result', tool_use_id: 'tu_2', content: '{"slug":"notes/a-example","content":"same"}' }]],
      [5, 'assistant', [
        { type: 'tool_use', id: 'tu_3', name: 'brain_get_page', input: { slug: 'notes/a-example' } },
        { type: 'tool_use', id: 'tu_4', name: 'brain_get_page', input: { slug: 'notes/a-example' } },
      ]],
    ];
    for (const [idx, role, blocks] of rows) {
      await engine.executeRaw(
        `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks) VALUES ($1, $2, $3, $4::text::jsonb)`,
        [ctx.id, idx, role, JSON.stringify(blocks)],
      );
    }
    for (const [mIdx, ord, id] of [[1, 0, 'tu_1'], [3, 0, 'tu_2'], [5, 0, 'tu_3']] as const) {
      await engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, output)
         VALUES ($1, $2, $3, $4, 'brain_get_page', $5::text::jsonb, 'complete', $6::text::jsonb)`,
        [ctx.id, mIdx, ord, id, JSON.stringify({ slug: 'notes/a-example' }), JSON.stringify({ slug: 'notes/a-example', content: 'same' })],
      );
    }

    // Turn 4 (call #5) will stop the loop.
    const client = new FakeMessagesClient([
      { content: [{ type: 'tool_use', id: 'tu_5', name: 'brain_get_page', input: { slug: 'notes/a-example' } }] as any },
    ]);
    const handler = makeSubagentHandler({ engine, client, toolRegistry: [tool] });
    const res = await handler(ctx);
    expect(res.stop_reason).toBe('doom_loop');

    // Check synthesized closing user turn idx 6: ordinal 0 has warning ONCE, ordinal 1 has NO duplicate warning!
    const msg6Rows = await engine.executeRaw<{ content_blocks: unknown }>(
      `SELECT content_blocks FROM subagent_messages WHERE job_id = $1 AND message_idx = 6`, [ctx.id],
    );
    const msg6Blocks = (typeof msg6Rows[0]!.content_blocks === 'string'
      ? JSON.parse(msg6Rows[0]!.content_blocks as string)
      : msg6Rows[0]!.content_blocks) as Array<{ type: string; tool_use_id?: string; content?: string }>;
    const r3 = msg6Blocks.find(b => b.tool_use_id === 'tu_3')!;
    const r4 = msg6Blocks.find(b => b.tool_use_id === 'tu_4')!;
    expect(String(r3.content)).toContain('[system] Loop warning:');
    expect(String(r4.content)).not.toContain('[system] Loop warning:');
  });

  test('(d) legacy ordinal=NULL rows + repeating toolu_01 + gateway unknown-tool calls with no DB row', async () => {
    await engine.setConfig('agent.use_gateway_loop', 'true');
    const ctx = await makeCtx({ prompt: 'legacy + unknown tool', model: 'openai:gpt-4o' });
    // Pre-seed 4 prior closed turns where provider reused toolu_01 on every turn:
    // turns 1 & 2 are legacy ordinal=NULL rows for unregistered tool 'ghost_tool',
    // turns 3 & 4 have NO execution rows at all (gateway live unknown-tool path)!
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks) VALUES ($1, 0, 'user', $2::text::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'legacy + unknown tool' }])],
    );
    for (let t = 0; t < 4; t++) {
      const aIdx = 1 + t * 2;
      const uIdx = aIdx + 1;
      await engine.executeRaw(
        `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, model) VALUES ($1, $2, 'assistant', $3::text::jsonb, 'openai:gpt-4o')`,
        [ctx.id, aIdx, JSON.stringify([{ type: 'tool-call', toolCallId: 'toolu_01', toolName: 'ghost_tool', input: { x: 1 } }])],
      );
      await engine.executeRaw(
        `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks) VALUES ($1, $2, 'user', $3::text::jsonb)`,
        [ctx.id, uIdx, JSON.stringify([{ type: 'tool-result', toolCallId: 'toolu_01', toolName: 'ghost_tool', output: 'tool "ghost_tool" is not in the registry for this subagent', isError: true }])],
      );
      if (t < 2) {
        // Legacy ordinal IS NULL row
        await engine.executeRaw(
          `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, error)
           VALUES ($1, $2, NULL, 'toolu_01', 'ghost_tool', $3::text::jsonb, 'failed', 'tool "ghost_tool" is not in the registry for this subagent')`,
          [ctx.id, aIdx, JSON.stringify({ x: 1 })],
        );
      }
    }

    // 5th call (same repeating toolu_01, unknown tool) MUST trigger immediate doom_loop stop!
    const mock = makeGatewayMock([
      () => ({
        text: '',
        blocks: [{ type: 'tool-call', toolCallId: 'toolu_01', toolName: 'ghost_tool', input: { x: 1 } }],
        stopReason: 'tool_calls',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'openai:gpt-4o',
        providerId: 'openai',
      }),
    ]);

    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const res = await handler(ctx);
    expect(res.stop_reason).toBe('doom_loop');
    expect(res.turns_count).toBe(5);
    expect(mock.callCount()).toBe(1);
    // Unregistered tool name sanitized to 'unknown' in diagnostic
    expect(res.doom_loop?.tool_name).toBe('unknown');
  });

  test('(e) frozen config snapshot in message_idx=0 survives mid-job config edit on resume', async () => {
    const tool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { slug: 'notes/frozen-example', content: 'static' }; },
    };

    // Run turn 1 & 2, then simulate crash by throwing after turn 2
    const ctx = await makeCtx({ prompt: 'frozen config test' });
    const crashClient = new FakeMessagesClient([
      { content: [{ type: 'tool_use', id: 'tu_1', name: 'brain_get_page', input: { slug: 'notes/frozen-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_2', name: 'brain_get_page', input: { slug: 'notes/frozen-example' } }] as any },
    ]);
    const h1 = makeSubagentHandler({ engine, client: crashClient, toolRegistry: [tool] });
    await expect(h1(ctx)).rejects.toThrow('FakeMessagesClient ran out');

    // Operator edits DB config mid-job to disable doom loop / raise stop to 9
    await engine.setConfig('agent.doom_loop.enabled', 'false');
    await engine.setConfig('agent.doom_loop.stop', '9');

    // Resume job: MUST obey frozen snapshot (enabled: true, stopAt: 5) from message_idx=0!
    const resumeClient = new FakeMessagesClient([
      { content: [{ type: 'tool_use', id: 'tu_3', name: 'brain_get_page', input: { slug: 'notes/frozen-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_4', name: 'brain_get_page', input: { slug: 'notes/frozen-example' } }] as any },
      { content: [{ type: 'tool_use', id: 'tu_5', name: 'brain_get_page', input: { slug: 'notes/frozen-example' } }] as any },
      { content: [{ type: 'text', text: 'must not run' }] as any, stop_reason: 'end_turn' },
    ]);
    const h2 = makeSubagentHandler({ engine, client: resumeClient, toolRegistry: [tool] });
    const res = await h2(ctx);
    expect(res.stop_reason).toBe('doom_loop');
    expect(res.turns_count).toBe(5);
    expect(resumeClient.calls.length).toBe(3);
  });
});

// ── 4. Accounting, Burst, Audit Privacy & skillopt Unsteered ───────────

describe('Accounting, intra-turn burst, audit privacy, and skillopt default', () => {
  test('intra-turn 6-call burst stops at call #5, skips call #6 with 0 exec rows, sets burst=true', async () => {
    let execCount = 0;
    const tool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { execCount++; return { slug: 'notes/burst-example', content: 'same' }; },
    };
    const client = new FakeMessagesClient([
      {
        content: Array.from({ length: 6 }, (_, i) => ({
          type: 'tool_use',
          id: `tu_b${i}`,
          name: 'brain_get_page',
          input: { slug: 'notes/burst-example' },
        })) as any,
      },
    ]);
    const handler = makeSubagentHandler({ engine, client, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'burst' });
    const res = await handler(ctx);

    expect(res.stop_reason).toBe('doom_loop');
    expect(res.doom_loop).toMatchObject({ tool_name: 'brain_get_page', kind: 'read', count: 5, burst: true, ordinal: 4 });
    expect(execCount).toBe(5); // 6th call never ran!

    const rows = await engine.executeRaw<{ ordinal: number }>(
      'SELECT ordinal FROM subagent_tool_executions WHERE job_id = $1 ORDER BY ordinal', [ctx.id],
    );
    expect(rows.map(r => r.ordinal)).toEqual([0, 1, 2, 3, 4]);
  });

  test('finalizeWriteAccounting: require_writes + allow_clean_zero_writes refuses doom_loop with 0 writes, preserves >=1 write', async () => {
    const getTool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { slug: 'notes/x-example', content: 'same' }; },
    };
    const putTool: ToolDef = {
      name: 'brain_put_page',
      description: 'Write',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { status: 'staged', slug: 'notes/saved-example' }; },
    };

    // Case 1: 0 writes + require_writes + allow_clean_zero_writes -> UnrecoverableError
    const c1 = new FakeMessagesClient(Array.from({ length: 5 }, (_, i) => ({
      content: [{ type: 'tool_use', id: `z_${i}`, name: 'brain_get_page', input: { slug: 'notes/x-example' } }] as any,
    })));
    const h1 = makeSubagentHandler({ engine, client: c1, toolRegistry: [getTool, putTool] });
    const ctx1 = await makeCtx({ prompt: 'zero writes', require_writes: true, allow_clean_zero_writes: true });
    await expect(h1(ctx1)).rejects.toBeInstanceOf(UnrecoverableError);

    // Case 2: 1 staged write BEFORE loop + skipped suffix brain_put_page -> completes with pages_written=1, pages_failed=0!
    const c2 = new FakeMessagesClient([
      { content: [{ type: 'tool_use', id: 'w_0', name: 'brain_put_page', input: { slug: 'notes/saved-example', content: 'ok' } }] as any },
      {
        content: [
          ...Array.from({ length: 5 }, (_, i) => ({ type: 'tool_use', id: `g_${i}`, name: 'brain_get_page', input: { slug: 'notes/x-example' } })),
          { type: 'tool_use', id: 'w_skip', name: 'brain_put_page', input: { slug: 'notes/skipped-example', content: 'no' } },
        ] as any,
      },
    ]);
    const h2 = makeSubagentHandler({ engine, client: c2, toolRegistry: [getTool, putTool] });
    const ctx2 = await makeCtx({ prompt: 'one write then loop', require_writes: true });
    const res2 = await h2(ctx2);
    expect(res2.stop_reason).toBe('doom_loop');
    expect(res2.pages_attempted).toBe(1);
    expect(res2.pages_written).toBe(1);
    expect(res2.pages_failed).toBe(0);
    expect(res2.doom_loop?.burst).toBe(true);
  });

  test('audit JSONL logs doom_loop_warn/stop with sanitized unknown tool_name and zero PII/inputs/hashes', async () => {
    const tmpAudit = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-doom-audit-'));
    try {
      await withEnv({ GBRAIN_AUDIT_DIR: tmpAudit }, async () => {
        const secretPayload = 'PRIVATE_SECRET_INPUT_ALICE_EXAMPLE_999';
        const client = new FakeMessagesClient(Array.from({ length: 5 }, (_, i) => ({
          content: [{ type: 'tool_use', id: `u_${i}`, name: 'invented_secret_tool_xyz', input: { secret: secretPayload } }] as any,
        })));
        const handler = makeSubagentHandler({ engine, client, toolRegistry: [] });
        const ctx = await makeCtx({ prompt: 'audit privacy' });
        const res = await handler(ctx);
        expect(res.stop_reason).toBe('doom_loop');

        const events = readSubagentAuditForJob(ctx.id);
        const warnEv = events.find(e => e.type === 'heartbeat' && e.event === 'doom_loop_warn');
        const stopEv = events.find(e => e.type === 'heartbeat' && e.event === 'doom_loop_stop');
        expect(warnEv).toBeDefined();
        expect(stopEv).toBeDefined();
        expect((warnEv as any).tool_name).toBe('unknown');
        expect((stopEv as any).tool_name).toBe('unknown');
        expect((stopEv as any).kind).toBe('error');
        expect((stopEv as any).count).toBe(5);
        expect((stopEv as any).window_size).toBe(10);
        expect((stopEv as any).burst).toBe(false);

        // Raw audit file must never contain input payload or invented tool name on doom_loop events
        expect(JSON.stringify(warnEv)).not.toContain(secretPayload);
        expect(JSON.stringify(stopEv)).not.toContain(secretPayload);
        expect(JSON.stringify(stopEv)).not.toContain('invented_secret_tool_xyz');
        expect(JSON.stringify(stopEv)).not.toContain('targetKey');
        expect(JSON.stringify(stopEv)).not.toContain('outcomeHash');
      });
    } finally {
      fs.rmSync(tmpAudit, { recursive: true, force: true });
    }
  });

  test('gateway.toolLoop without doomLoop option stays unsteered (skillopt/rollout default)', async () => {
    let calls = 0;
    configureGateway({ env: { OPENAI_API_KEY: 'test-key-synthetic' } });
    __setChatTransportForTests(async () => {
      calls++;
      if (calls <= 6) {
        return {
          text: '',
          blocks: [{ type: 'tool-call', toolCallId: `s_${calls}`, toolName: 'echo', input: { q: 'same' } }],
          stopReason: 'tool_calls',
          usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'openai:gpt-4o',
          providerId: 'openai',
        };
      }
      return {
        text: 'finished all 6',
        blocks: [{ type: 'text', text: 'finished all 6' }],
        stopReason: 'end',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'openai:gpt-4o',
        providerId: 'openai',
      };
    });
    const res = await toolLoop({
      model: 'openai:gpt-4o',
      initialMessages: [{ role: 'user', content: 'run' }],
      tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }],
      toolHandlers: new Map([['echo', { idempotent: true, execute: async () => ({ same: true }) }]]),
      maxTurns: 10,
    });
    expect(res.stopReason).toBe('end');
    expect(res.totalTurns).toBe(6);
    expect(calls).toBe(7);
    expect(res.finalText).toBe('finished all 6');
  });

  test('isPendingToolWrite, RateLeaseUnavailableError, and DelegationDeniedError are excluded from doom-loop counts', async () => {
    const restore = __setMaintenanceWriteWaitForTests(0);
    try {
      // 1. isPendingToolWrite throws before settling and never increments doom-loop counts
      let writeCalls = 0;
      const pendingWriteTool: ToolDef = {
        name: 'brain_put_page',
        description: 'Write',
        input_schema: { type: 'object' },
        idempotent: true,
        async execute(input: any) {
          writeCalls++;
          const receipt = { request_id: input.request_id, state: 'queued', retry_after_ms: 10 };
          const err = new OperationError('write_pending', 'The write is accepted and is still pending.', 'Read its receipt.');
          err.writeRequest = receipt as never;
          err.writeError = 'write_pending';
          throw err;
        },
      };
      const ctxP = await makeCtx({ prompt: 'pending write' });
      const hP = makeSubagentHandler({
        engine,
        client: new FakeMessagesClient([
          { content: [{ type: 'tool_use', id: 'p_1', name: 'brain_put_page', input: { slug: 'notes/p-example', content: 'x' } }] as any },
        ]),
        toolRegistry: [pendingWriteTool],
      });
      await expect(hP(ctxP)).rejects.toMatchObject({ code: 'write_pending' });
      expect(writeCalls).toBe(1);
      const msgsP = await engine.executeRaw<{ role: string; content_blocks: unknown }>(
        'SELECT role, content_blocks FROM subagent_messages WHERE job_id = $1 ORDER BY message_idx', [ctxP.id],
      );
      expect(msgsP.some(m => JSON.stringify(m.content_blocks).includes('gbrain_doom_loop_stop'))).toBe(false);

      // 2. RateLeaseUnavailableError requeues before turn runs and never counts toward doom-loop
      const holderJob = await queue.add('subagent', { prompt: 'holder' }, {}, { allowProtectedSubmit: true });
      const held = await acquireLease(engine, 'test:doom-lease', holderJob.id, 1, { ttlMs: 60_000 });
      expect(held.acquired).toBe(true);
      const ctxL = await makeCtx({ prompt: 'lease full' });
      const hL = makeSubagentHandler({
        engine,
        client: new FakeMessagesClient([]),
        toolRegistry: [],
        rateLeaseKey: 'test:doom-lease',
        maxConcurrent: 1,
      });
      await expect(hL(ctxL)).rejects.toBeInstanceOf(RateLeaseUnavailableError);

      // 3. DelegationDeniedError string is excluded by tracker
      const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_put_page']));
      const denied = new DelegationDeniedError(['delegated_tool_withdrawn']);
      for (let i = 1; i <= 6; i++) {
        const d = tracker.record({
          messageIdx: i * 2 - 1,
          ordinal: 0,
          toolName: 'brain_put_page',
          input: { slug: 'notes/denied-example', content: 'x' },
          output: i % 2 === 0 ? `${denied.name}: ${denied.message}` : denied.message,
          isError: true,
        });
        expect(d.action).toBe('none');
      }
    } finally {
      restore();
    }
  });

  test('all-failed brain_put_page doom_loop throws UnrecoverableError when require_writes=true and remote caller cannot loosen thresholds', async () => {
    const failingPut: ToolDef = {
      name: 'brain_put_page',
      description: 'Write',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { status: 'error', error: 'namespace violation' }; },
    };
    const c1 = new FakeMessagesClient(Array.from({ length: 6 }, (_, i) => ({
      content: [{ type: 'tool_use', id: `f_${i}`, name: 'brain_put_page', input: { slug: 'notes/bad-example', content: 'x' } }] as any,
    })));
    const ctx1 = await makeCtx({ prompt: 'all failed writes', require_writes: true });
    await expect(makeSubagentHandler({ engine, client: c1, toolRegistry: [failingPut] })(ctx1)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(c1.calls.length).toBe(5); // stopped at 5 instead of running turn 6!

    // End-to-end remote authority clamp: delegated job trying to disable doom_loop still stops at 5
    const readTool: ToolDef = {
      name: 'brain_get_page',
      description: 'Read',
      input_schema: { type: 'object' },
      idempotent: true,
      async execute() { return { slug: 'notes/remote-example', content: 'unchanged' }; },
    };
    const c2 = new FakeMessagesClient(Array.from({ length: 6 }, (_, i) => ({
      content: [{ type: 'tool_use', id: `r_${i}`, name: 'brain_get_page', input: { slug: 'notes/remote-example' } }] as any,
    })));
    await engine.executeRaw(`INSERT INTO oauth_clients
      (client_id, client_name, client_secret_hash, scope, grant_types, redirect_uris, token_endpoint_auth_method,
       source_id, bound_source_id, federated_read, bound_tools, delegated_namespace, delegated_slug_prefixes, budget_usd_per_day)
      VALUES ('client-acme-example','acme-example','','agent',ARRAY['client_credentials'],ARRAY[]::text[],'client_secret_post',
        'default','default',ARRAY['default'],ARRAY['get_page'],'prefixes',ARRAY['wiki/agents/*'],NULL)`);
    const snapshot = submissionSnapshot(await currentDelegationGrant(engine, 'client-acme-example'), {});
    const remoteData = {
      prompt: 'remote attempt disable',
      allowed_tools: snapshot.tools,
      allowed_slug_prefixes: snapshot.slugPrefixes,
      source_id: snapshot.sourceId,
      doom_loop: { enabled: false, stopAt: 20, windowSize: 4 },
      __owner_client_id: 'client-acme-example',
      __delegation_grant: snapshot,
    };
    const remoteJob = await queue.add('subagent', remoteData, {}, { allowProtectedSubmit: true, delegatedClientId: 'client-acme-example' });
    const ctxRemote: MinionJobContext = {
      id: remoteJob.id,
      name: 'subagent',
      data: remoteData,
      attempts_made: 0,
      idempotency_key: null,
      signal: new AbortController().signal,
      shutdownSignal: new AbortController().signal,
      deadlineAtMs: null,
      updateProgress: async () => {},
      updateTokens: async () => {},
      log: async () => {},
      isActive: async () => true,
      readInbox: async () => [],
    };
    const resRemote = await makeSubagentHandler({ engine, client: c2, toolRegistry: [readTool] })(ctxRemote);
    expect(resRemote.stop_reason).toBe('doom_loop');
    expect(resRemote.turns_count).toBe(5);
    expect(c2.calls.length).toBe(5);
  });

  test('findTerminalDoomLoopStop detects server-owned marker only', () => {
    expect(findTerminalDoomLoopStop([
      { message_idx: 0, role: 'user', content_blocks: [{ type: 'text', text: 'hi' }], tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null },
    ])).toBeNull();
    expect(findTerminalDoomLoopStop([
      {
        message_idx: 2,
        role: 'user',
        content_blocks: [{
          type: 'gbrain_doom_loop_stop',
          version: 1,
          message_idx: 1,
          ordinal: 4,
          tool_name: 'brain_get_page',
          kind: 'error',
          count: 5,
          window_size: 10,
          burst: true,
        }],
        tokens_in: null, tokens_out: null, tokens_cache_read: null, tokens_cache_create: null, model: null,
      },
    ])).toMatchObject({ tool_name: 'brain_get_page', ordinal: 4, burst: true });
  });

  test('R51-fix1: bare Error: prefix normalizes identically to raw err.message', () => {
    expect(normalizeErrorOutcome('Error: missing page\n    at fn (x.ts:1:1)'))
      .toBe(normalizeErrorOutcome('missing page'));
    expect(normalizeErrorOutcome('OperationError: missing page'))
      .toBe(normalizeErrorOutcome('Error: missing page'));
    // JSON-encoded error message inside Error.stack must match raw live err.message
    const jsonMsg = '{"code":"not_found","message":"missing page"}';
    expect(normalizeErrorOutcome(`Error: ${jsonMsg}\n    at fn (x.ts:1:1)`))
      .toBe(normalizeErrorOutcome(jsonMsg));
    expect(normalizeErrorOutcome('Error: tool "foo" is not available\n    at fn (x.ts:1:1)'))
      .toBe('code:tool_not_registered');
    // Mixed 4-live + 1-replayed JSON-error stack sequence must hard-stop on the 5th call
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page']));
    for (let i = 1; i <= 4; i++) {
      tracker.record({ messageIdx: i * 2 - 1, ordinal: 0, toolName: 'brain_get_page', input: { slug: 'notes/a' }, output: jsonMsg, isError: true });
    }
    const fifth = tracker.record({
      messageIdx: 9, ordinal: 0, toolName: 'brain_get_page', input: { slug: 'notes/a' },
      output: `Error: ${jsonMsg}\n    at fn (x.ts:1:1)`, isError: true,
    });
    expect(fifth.action).toBe('stop');
  });

  test('R51-fix3: canonicalizer enforces recursion depth cap (ineligible, never throws RangeError)', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 80; i++) deep = { next: deep };
    expect(computeTargetKey('brain_search', deep)).toBeNull();
    expect(computeTargetKey('brain_search', { ['k'.repeat(262_145)]: 1 })).toBeNull();
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_search']));
    for (let i = 1; i <= 5; i++) {
      const d = tracker.record({ messageIdx: i * 2 - 1, ordinal: 0, toolName: 'brain_search', input: deep, output: { ok: true }, isError: false });
      expect(d.action).toBe('none');
    }
  });

  test('R51-fix5: excluded DelegationDeniedError advances the 10-call sliding-window clock', () => {
    const tracker = new DoomLoopTracker(DEFAULT_DOOM_LOOP_CONFIG, new Set(['brain_get_page', 'brain_put_page']));
    const denied = new DelegationDeniedError(['delegated_tool_withdrawn']);
    for (let i = 1; i <= 4; i++) {
      tracker.record({ messageIdx: i * 2 - 1, ordinal: 0, toolName: 'brain_get_page', input: { slug: 'notes/a' }, output: { content: 'same' }, isError: false });
    }
    for (let i = 5; i <= 14; i++) {
      const d = tracker.record({ messageIdx: i * 2 - 1, ordinal: 0, toolName: 'brain_put_page', input: { slug: 'notes/b', content: 'x' }, output: denied.message, isError: true });
      expect(d.action).toBe('none');
    }
    // The 4 reads from calls 1..4 aged out of the 10-call window, so call 15 must NOT hard-stop.
    const d15 = tracker.record({ messageIdx: 29, ordinal: 0, toolName: 'brain_get_page', input: { slug: 'notes/a' }, output: { content: 'same' }, isError: false });
    expect(d15.action).toBe('none');
  });

  test('R51-fix6: request_id stripped for all persistence IPC mutation tools (brain_put_pages, edit_page, remember)', () => {
    expect(computeTargetKey('brain_put_pages', { pages: [{ slug: 'a' }], request_id: 'r1' }))
      .toBe(computeTargetKey('brain_put_pages', { pages: [{ slug: 'a' }], request_id: 'r2' }));
    expect(computeTargetKey('edit_page', { slug: 'a', old: 'x', new: 'y', request_id: 'r1' }))
      .toBe(computeTargetKey('edit_page', { slug: 'a', old: 'x', new: 'y', request_id: 'r2' }));
    expect(computeTargetKey('brain_remember', { fact: 'f', request_id: 'r1' }))
      .toBe(computeTargetKey('brain_remember', { fact: 'f', request_id: 'r2' }));
  });

  test('R51-fix8: gateway warning wrap/strip preserves genuine { result: X } tool output', () => {
    const wrapped = attachLoopWarningToGatewayOutput({ result: 'exact-payload' }, false, '[system] Loop warning: test');
    const stripped = stripLoopWarningFromTranscriptOutput(wrapped);
    expect(stripped.hadWarning).toBe(true);
    expect(stripped.output).toEqual({ result: 'exact-payload' });
  });

  test('R51-fix4: persisted gbrain_doom_loop_stop returns cleanly even if agent.use_gateway_loop is disabled for non-Anthropic model', async () => {
    await engine.setConfig('agent.use_gateway_loop', 'false');
    const job = await queue.add('subagent', { prompt: 'non-anthro stop', model: 'openai:gpt-5.4' }, {}, { allowProtectedSubmit: true });
    const jobId = job.id;
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, tokens_in, tokens_out)
       VALUES ($1, 0, 'user', $2::jsonb, NULL, NULL),
              ($1, 1, 'assistant', $3::jsonb, 12, 6),
              ($1, 2, 'user', $4::jsonb, NULL, NULL)`,
      [
        jobId,
        JSON.stringify([{ type: 'text', text: 'non-anthro stop' }]),
        JSON.stringify([{ type: 'tool-call', toolCallId: 'c1', toolName: 'brain_get_page', input: { slug: 'notes/a' } }]),
        JSON.stringify([
          { type: 'tool-result', toolCallId: 'c1', toolName: 'brain_get_page', output: { content: 'same' } },
          { type: 'gbrain_doom_loop_stop', version: 1, message_idx: 1, ordinal: 0, tool_name: 'brain_get_page', kind: 'read', count: 5, window_size: 10, burst: false },
        ]),
      ],
    );
    const handler = makeSubagentHandler({ engine, client: new FakeMessagesClient([]), toolRegistry: [] });
    const ctx: MinionJobContext = {
      id: jobId,
      name: 'subagent',
      data: { prompt: 'non-anthro stop', model: 'openai:gpt-5.4' },
      attempts_made: 1,
      idempotency_key: null,
      signal: new AbortController().signal,
      shutdownSignal: new AbortController().signal,
      deadlineAtMs: null,
      updateProgress: async () => {},
      updateTokens: async () => {},
      log: async () => {},
      isActive: async () => true,
      readInbox: async () => [],
    };
    const res = await handler(ctx);
    expect(res.stop_reason).toBe('doom_loop');
    expect(res.turns_count).toBe(1);
    expect(res.tokens.in).toBe(12);
    expect(res.doom_loop).toMatchObject({ tool_name: 'brain_get_page', kind: 'read', count: 5 });
  });

  test('R51-fix2: upgrade replay honors already-committed 6th-call write instead of fabricating DOOM_LOOP_SKIP_MESSAGE', async () => {
    const job = await queue.add('subagent', { prompt: 'upgrade replay' }, {}, { allowProtectedSubmit: true });
    const jobId = job.id;
    // Older worker: no gbrain_doom_loop_config in msg 0, 6-call batch in msg 1,
    // all 6 rows already settled in subagent_tool_executions before crash.
    const toolUses = [
      ...Array.from({ length: 5 }, (_, i) => ({ type: 'tool_use', id: `tu_${i}`, name: 'brain_get_page', input: { slug: 'notes/a' } })),
      { type: 'tool_use', id: 'tu_5', name: 'brain_put_page', input: { slug: 'notes/out', content: 'written' } },
    ];
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::jsonb), ($1, 1, 'assistant', $3::jsonb)`,
      [jobId, JSON.stringify([{ type: 'text', text: 'upgrade replay' }]), JSON.stringify(toolUses)],
    );
    for (let i = 0; i < 5; i++) {
      await engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, output)
         VALUES ($1, 1, $2, $3, 'brain_get_page', $4::jsonb, 'complete', $5::jsonb)`,
        [jobId, i, `tu_${i}`, JSON.stringify({ slug: 'notes/a' }), JSON.stringify({ content: 'same' })],
      );
    }
    await engine.executeRaw(
      `INSERT INTO subagent_tool_executions (job_id, message_idx, ordinal, tool_use_id, tool_name, input, status, output)
       VALUES ($1, 1, 5, 'tu_5', 'brain_put_page', $2::jsonb, 'complete', $3::jsonb)`,
      [jobId, JSON.stringify({ slug: 'notes/out', content: 'written' }), JSON.stringify({ slug: 'notes/out', committed: true })],
    );
    let writeExecs = 0;
    const tools: ToolDef[] = [
      { name: 'brain_get_page', description: 'r', input_schema: { type: 'object' }, idempotent: true, async execute() { return { content: 'same' }; } },
      { name: 'brain_put_page', description: 'w', input_schema: { type: 'object' }, idempotent: true, async execute() { writeExecs++; return { slug: 'notes/out', committed: true }; } },
    ];
    const handler = makeSubagentHandler({ engine, client: new FakeMessagesClient([]), toolRegistry: tools });
    const ctx: MinionJobContext = {
      id: jobId, name: 'subagent', data: { prompt: 'upgrade replay' },
      attempts_made: 1, idempotency_key: null, signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      deadlineAtMs: null, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
      isActive: async () => true, readInbox: async () => [],
    };
    const res = await handler(ctx);
    expect(res.stop_reason).toBe('doom_loop');
    expect(writeExecs).toBe(0);
    const closing = await engine.executeRaw<{ content_blocks: unknown }>(
      `SELECT content_blocks FROM subagent_messages WHERE job_id = $1 AND message_idx = 2`,
      [jobId],
    );
    const blocks = (typeof closing[0]!.content_blocks === 'string'
      ? JSON.parse(closing[0]!.content_blocks)
      : closing[0]!.content_blocks) as Array<{ tool_use_id?: string; content?: string; is_error?: boolean }>;
    const sixth = blocks.find(b => b.tool_use_id === 'tu_5');
    expect(sixth?.is_error).toBeUndefined();
    expect(sixth?.content).toContain('"committed":true');
    expect(sixth?.content).not.toContain('Tool call skipped');
  });

  test('R51-fix7: direct path settles failed tool row on AIInvocationPolicyError instead of leaving row pending', async () => {
    const { withAIInvocationGuard, invokeAI } = await import('../src/core/ai/invocation-guard.ts');
    const job = await queue.add('subagent', { prompt: 'policy error direct' }, {}, { allowProtectedSubmit: true });
    const jobId = job.id;
    const client = new FakeMessagesClient([
      {
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_pol', name: 'policy_tool', input: { q: 'x' } }],
        usage: { input_tokens: 10, output_tokens: 4 },
      },
      {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'handled policy denial' }],
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    ]);
    const policyTool: ToolDef = {
      name: 'policy_tool',
      description: 'triggers real AIInvocationGuard refusal',
      input_schema: { type: 'object' },
      idempotent: false,
      async execute() {
        return await withAIInvocationGuard(
          async () => { throw new Error('spend cap exceeded'); },
          () => invokeAI({ operation: 'test', model: 'anthropic:claude-sonnet-4-6', kind: 'chat' }, async () => 'ok', () => null),
        );
      },
    };
    const handler = makeSubagentHandler({ engine, client, toolRegistry: [policyTool] });
    const ctx: MinionJobContext = {
      id: jobId, name: 'subagent', data: { prompt: 'policy error direct' },
      attempts_made: 0, idempotency_key: null, signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
      deadlineAtMs: null, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
      isActive: async () => true, readInbox: async () => [],
    };
    const res = await handler(ctx);
    expect(res.stop_reason).toBe('end_turn');
    expect(res.result).toBe('handled policy denial');
    const rows = await engine.executeRaw<{ status: string }>(
      `SELECT status FROM subagent_tool_executions WHERE job_id = $1`,
      [jobId],
    );
    expect(rows[0]?.status).toBe('failed');
  });
});
