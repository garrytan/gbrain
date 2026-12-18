import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opaqueId } from '../src/core/episodes/identity.ts';
import { normalizeRows } from '../src/core/episodes/service.ts';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import type { EpisodeRead, EpisodeScope, EpisodeSlice } from '../src/core/episodes/types.ts';
import {
  clearGatewayKeyCacheForTest,
  readOpenClaw,
  type ReadOpenClawOptions,
} from '../src/core/episodes/openclaw.ts';
import {
  cliGatewayTransport,
  GatewayTransportError,
  type GatewayTransport,
} from '../src/core/transcripts/openclaw-gateway.ts';

const ROOT_SESSION = 'agent:dev:root-session';
const UNRELATED_SESSION = 'agent:dev:other-session';

function expectedCallId(raw: string): string {
  return opaqueId('call', 'openclaw-prod-a', 'sha256:' + createHash('sha256').update(raw).digest('hex'));
}

const SCOPE: EpisodeScope = {
  source_id: 'eng',
  tenant: 'lab',
  project: 'demo',
  room: 'dev',
};

const DICT = ['search_brain', 'read_file', 'sessions_spawn', 'rate_limited'];
const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const SINCE = '2026-12-09T00:00:00.000Z';
const UNTIL = '2026-12-10T12:00:00.000Z';

const dir = mkdtempSync(join(tmpdir(), 'episodes-oc-gw-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeGwReq(overrides: Partial<EpisodeRead> = {}): EpisodeRead {
  return {
    scope: SCOPE,
    input: {
      id: 'oc-gw-1',
      origin: 'openclaw-gateway',
      producer: 'openclaw-prod-a',
      principal: 'alice-example',
      session_key: ROOT_SESSION,
      ...overrides.input,
    },
    cursor: overrides.cursor ?? {},
    dictionary: overrides.dictionary ?? DICT,
    maxBytes: overrides.maxBytes ?? 1_048_576,
    maxEvents: overrides.maxEvents ?? 100,
    deadline: overrides.deadline ?? NOW + 30_000,
    since: overrides.since ?? SINCE,
    until: overrides.until ?? UNTIL,
    live: overrides.live ?? true,
  };
}

function auditEvent(overrides: Record<string, unknown>): Record<string, unknown> {
  const eventType = (overrides.eventType as string) ?? 'agent_run';
  return {
    eventType,
    schemaVersion: 1,
    eventId: 'evt-1',
    sequence: 10,
    sourceSequence: 10,
    occurredAt: Date.parse('2026-12-10T10:00:00.000Z'),
    kind: eventType === 'tool_action' ? 'tool_action' : eventType === 'agent_run' ? 'agent_run' : 'message',
    action: eventType === 'tool_action' ? 'invoke' : 'run',
    status: 'succeeded',
    actor: { kind: 'agent', id: 'dev' },
    redaction: { mode: 'metadata' },
    agentId: 'dev',
    runId: 'run-raw-1',
    sessionKey: ROOT_SESSION,
    sessionId: 'sess-phys-1',
    ...overrides,
  };
}

describe('openclaw-gateway episode reader', () => {
  test('stock audit digests reconcile four file calls and results, preserving both citations and incompatible evidence', async () => {
    const path = join(dir, 'stock-overlap.jsonl');
    const stamp = '2026-12-10T10:00:00.000Z';
    const hash = (id: string) => 'sha256:' + createHash('sha256').update(id).digest('hex');
    const ids = ['first', 'second', 'third', hash('first')];
    const sessionId = 'physical-1';
    const messages = ids.flatMap((id, i) => [
      { role: 'assistant', content: [{ type: 'toolCall', id, name: 'read_file' }] },
      { role: 'toolResult', toolName: 'read_file', toolCallId: id, isError: i === 0 || i === 3, content: [] },
    ]);
    writeFileSync(path, [
      { type: 'session', version: 3, id: sessionId, timestamp: stamp },
      ...messages.map((message, i) => ({ type: 'message', timestamp: stamp, id: `msg-${i}`, message })),
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    const gwReq = makeGwReq({ live: false });
    const fileReq: EpisodeRead = {
      ...gwReq, input: { id: 'file', origin: 'openclaw-file', producer: gwReq.input.producer, principal: 'local', path },
    };
    const file = await readOpenClaw(fileReq, { now: () => NOW });
    const wire = ids.flatMap((id, i) => ['started', i === 0 || i === 3 ? 'failed' : 'succeeded'].map((status, j) =>
      auditEvent({
        eventId: `audit-${i}-${j}`, eventType: 'tool_action', status, sessionId, sequence: 2 * i + j + 1,
        toolName: 'read_file', toolCallId: hash(id), redaction: 'metadata_only',
      })));
    const transport: GatewayTransport = {
      async call(method, params) {
        expect(method).toBe('audit.activity.list');
        return { events: params.kind === 'tool_action' ? wire : [] };
      },
    };
    const start = await readOpenClaw(gwReq, { transport, now: () => NOW });
    const audit = await readOpenClaw({ ...gwReq, cursor: start.cursor }, { transport, now: () => NOW });
    const f = normalizeRows(fileReq, file.events, stamp, {}).filter(r => r.kind === 'tool_call' || r.kind === 'tool_result');
    const g = normalizeRows(gwReq, audit.events, stamp, {});
    const project = (rows: typeof f, event?: string) => projectEpisodes(rows, {
      source_id: SCOPE.source_id, project: SCOPE.project, view: event ? 'event' : 'timeline', event,
    }, UNTIL);
    expect(f).toHaveLength(8);
    expect(g).toHaveLength(8);
    const all = [...f, ...g];
    const merged = project(all);
    expect(merged.items).toHaveLength(8);
    expect(merged.gaps).toEqual({});
    expect(project([...all].reverse())).toEqual(merged);
    for (const [i, row] of g.entries()) {
      const pair = project(all, row.event_id).items;
      expect(pair).toHaveLength(1);
      expect(pair[0]!.reconciled_event_ids).toEqual([f[i]!.event_id, row.event_id].sort());
      expect(pair[0]!.status).toBe(row.status);
    }
    for (const change of [
      { session_id: null }, { session_id: 's-other' }, { producer: 'other' }, { room: 'other' },
      { tenant: 'other' }, { attempt: 2 }, { call_id: g[2]!.call_id },
    ]) {
      expect(project([f[0]!, { ...g[0]!, ...change }]).items).toHaveLength(2);
    }
    const ambiguous = project([f[0]!, { ...f[0]!, event_id: 'second-copy' }, g[0]!]);
    expect(ambiguous.items).toHaveLength(3);
    expect(ambiguous.gaps.ambiguous_reconciliation).toBe(1);
    const conflict = project([f[1]!, { ...g[1]!, status: 'ok', tool_exit_ok: true }]);
    expect(conflict.items).toHaveLength(2);
    expect(conflict.items.every(item => item.disputed && item.conflict_fields.includes('status'))).toBe(true);
    expect(project([f[0]!, { ...g[0]!, tool: 'other' }]).gaps.reconciliation_conflict).toBe(1);
  });

  test('reads audit.activity.list v1 one RPC per slice, freezes window across newest-first pages, maps fields and drops messages', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const transport: GatewayTransport = {
      async call(method, params) {
        calls.push({ method, params });
        if (method === 'audit.activity.list' && params.kind === 'agent_run') {
          if (!params.cursor) {
            return {
              events: [
                auditEvent({ eventId: 'e-run-2', sequence: 20, sourceSequence: 20, occurredAt: Date.parse('2026-12-10T10:05:00.000Z'), status: 'failed', errorCode: 'rate_limited' }),
                // Defensive drop: message record even if server returns one
                {
                  eventType: 'inbound_message', schemaVersion: 1, eventId: 'e-msg-1', sequence: 19, sourceSequence: 19,
                  occurredAt: Date.parse('2026-12-10T10:04:00.000Z'), kind: 'message', direction: 'inbound',
                  action: 'receive', status: 'succeeded',
                  actor: { kind: 'channel_sender', id: 'hmac-sha256:v1:0123456789abcdef0123456789abcdef:' + 'a'.repeat(64) },
                  redaction: { mode: 'strict' }, channel: 'telegram',
                },
              ],
              nextCursor: 'page-2-token',
            };
          }
          return {
            events: [
              auditEvent({ eventId: 'e-run-1', sequence: 10, sourceSequence: 10, occurredAt: Date.parse('2026-12-10T10:00:00.000Z'), status: 'started' }),
            ],
          };
        }
        if (method === 'audit.activity.list' && params.kind === 'tool_action') {
          return {
            events: [
              auditEvent({
                eventType: 'tool_action', eventId: 'e-tool-2', sequence: 15, sourceSequence: 15,
                occurredAt: Date.parse('2026-12-10T10:02:00.000Z'), status: 'timed_out',
                toolCallId: 'tc-1', toolName: 'search_brain',
              }),
              auditEvent({
                eventType: 'tool_action', eventId: 'e-tool-1', sequence: 14, sourceSequence: 14,
                occurredAt: Date.parse('2026-12-10T10:01:00.000Z'), status: 'started',
                toolCallId: 'tc-1', toolName: 'unmapped_secret_tool',
                sessionId: undefined, // verify fallback sessionKey NEVER becomes session_id!
              }),
              // Wrong sessionKey from buggy gateway must be dropped!
              auditEvent({
                eventType: 'tool_action', eventId: 'e-other-sess', sequence: 13, sourceSequence: 13,
                occurredAt: Date.parse('2026-12-10T10:00:30.000Z'), status: 'succeeded',
                sessionKey: UNRELATED_SESSION, toolCallId: 'tc-x', toolName: 'search_brain',
              }),
            ],
          };
        }
        if (method === 'sessions.list') {
          return { sessions: [], hasMore: false };
        }
        throw new Error('unexpected method ' + method);
      },
    };

    const opts: ReadOpenClawOptions = { transport, now: () => NOW };
    let cursor: Record<string, unknown> = {};
    const allEvents = [];
    const totalGaps: Record<string, number> = {};
    let sliceCount = 0;

    while (sliceCount < 10) {
      const beforeCalls = calls.length;
      const slice = await readOpenClaw(makeGwReq({ cursor }), opts);
      sliceCount++;
      // STRICT ONE RPC PER SLICE invariant!
      expect(calls.length - beforeCalls).toBe(1);
      expect(slice.retry).toBeUndefined();
      allEvents.push(...slice.events);
      for (const [k, v] of Object.entries(slice.gaps)) totalGaps[k] = (totalGaps[k] ?? 0) + v;
      cursor = slice.cursor;
      expect(JSON.stringify(cursor)).not.toContain('page-2-token');
      // Watermark MUST NOT advance until sweep completes!
      if (slice.more) {
        expect(cursor.watermarkMs).toBeUndefined();
      } else {
        expect(cursor.watermarkMs).toBe(Date.parse(UNTIL));
        break;
      }
    }

    // 2 pages agent_run + 1 page tool_action + 1 page sessions.list = 4 RPC slices
    expect(sliceCount).toBe(4);
    expect(calls[0]!.params).toMatchObject({ sessionKey: ROOT_SESSION, kind: 'agent_run', after: Date.parse(SINCE), before: Date.parse(UNTIL) });
    expect(calls[1]!.params).toMatchObject({ sessionKey: ROOT_SESSION, kind: 'agent_run', after: Date.parse(SINCE), before: Date.parse(UNTIL), cursor: 'page-2-token' });
    expect(calls[2]!.params).toMatchObject({ sessionKey: ROOT_SESSION, kind: 'tool_action', after: Date.parse(SINCE), before: Date.parse(UNTIL) });

    expect(allEvents).toHaveLength(4);
    const runFail = allEvents[0]!;
    expect(runFail.kind).toBe('run');
    expect(runFail.status).toBe('failed');
    expect(runFail.error_code).toBe('rate_limited');
    expect(runFail.reason).toBeUndefined();
    expect(runFail.session_id).toBe(opaqueId('session', 'openclaw-prod-a', 'sess-phys-1'));
    expect(runFail.run_id).toBe(opaqueId('run', 'openclaw-prod-a', 'run-raw-1'));
    expect(runFail.seq).toBe(20);

    const toolTimeout = allEvents[2]!;
    expect(toolTimeout.kind).toBe('tool_result');
    expect(toolTimeout.status).toBe('timeout');
    expect(toolTimeout.tool_exit_ok).toBe(false);
    expect(toolTimeout.task_verified_ok).toBeUndefined();
    expect(toolTimeout.tool).toBe('search_brain');
    expect(toolTimeout.call_id).toBe(expectedCallId('tc-1'));

    const toolStartNoSid = allEvents[3]!;
    expect(toolStartNoSid.kind).toBe('tool_call');
    expect(toolStartNoSid.status).toBe('running');
    expect(toolStartNoSid.tool).toBeUndefined();
    expect(toolStartNoSid.unknown_fields).toContain('tool');
    // Fallback sessionKey MUST NEVER become session_id!
    expect(toolStartNoSid.session_id ?? null).toBeNull();
    expect(toolStartNoSid.unknown_fields).toContain('session_id');

    expect(totalGaps.message_event_ignored).toBe(1);
    expect(totalGaps.unmapped_tool).toBe(1);
    expect(totalGaps.session_key_mismatch).toBe(1);

    // Zero raw sessionKey or unmapped tool in events/cursor
    const dump = JSON.stringify({ allEvents, cursor });
    expect(dump).not.toContain(ROOT_SESSION);
    expect(dump).not.toContain('unmapped_secret_tool');
    expect(dump).not.toContain('sess-phys-1');
    expect(dump).not.toContain('hmac-sha256');
  });

  test('explicit session_key required; no privilege by shared ownership; verified lineage with cycle/depth caps and cold-cache resume', async () => {
    // Missing session_key refused without calling transport
    let called = false;
    const noKey = await readOpenClaw(makeGwReq({ input: { id: 'x', origin: 'openclaw-gateway', producer: 'p', principal: 'u', session_key: undefined } }), {
      transport: { async call() { called = true; return {}; } },
      now: () => NOW,
    });
    expect(noKey.retry).toBe('invalid_input');
    expect(called).toBe(false);

    const CANARY_CHILD_KEY = 'agent:dev:subagent:CANARY-CHILD-555';
    const CANARY_SIBLING_KEY = 'agent:dev:CANARY-SIBLING-666';
    const queriedAuditKeys: string[] = [];

    const transport: GatewayTransport = {
      async call(method, params) {
        if (method === 'audit.activity.list') {
          queriedAuditKeys.push(String(params.sessionKey));
          if (params.kind === 'agent_run') {
            return { events: [auditEvent({ eventId: 'e-' + params.sessionKey, sessionKey: params.sessionKey, sessionId: 'sid-' + params.sessionKey, runId: 'r-' + params.sessionKey })] };
          }
          return { events: [] };
        }
        if (method === 'sessions.list') {
          return {
            hasMore: false,
            sessions: [
              // Sibling with SAME agentId & visibility: 'shared' — MUST NEVER be accessed!
              { key: CANARY_SIBLING_KEY, sessionId: 'sid-sib', agentId: 'dev', visibility: 'shared', chatType: 'direct', parentSessionKey: 'agent:dev:unrelated-other-root' },
              // Verified direct child via parentSessionKey
              { key: CANARY_CHILD_KEY, sessionId: 'sid-child-1', agentId: 'dev', parentSessionKey: ROOT_SESSION, createdAt: Date.parse('2026-12-10T10:01:00.000Z') },
              // Verified grandchild via spawnedBy
              { key: 'agent:dev:subagent:grandchild-2', sessionId: 'sid-gc-2', agentId: 'dev', spawnedBy: CANARY_CHILD_KEY, createdAt: Date.parse('2026-12-10T10:02:00.000Z') },
              { key: CANARY_CHILD_KEY, sessionId: 'sid-child-1', agentId: 'dev', parentSessionKey: 'agent:dev:subagent:grandchild-2', createdAt: Date.parse('2026-12-10T10:03:00.000Z') },
              // Beyond maxDescendantDepth=2
              { key: 'agent:dev:subagent:too-deep-3', sessionId: 'sid-deep-3', agentId: 'dev', spawnedBy: 'agent:dev:subagent:grandchild-2', createdAt: Date.parse('2026-12-10T10:04:00.000Z') },
            ],
          };
        }
        throw new Error('unexpected ' + method);
      },
    };

    const opts: ReadOpenClawOptions = { transport, now: () => NOW, maxDescendantDepth: 2 };
    let cursor: Record<string, unknown> = {};
    const events = [];
    const gaps: Record<string, number> = {};

    for (let i = 0; i < 20; i++) {
      // Simulate process crash + cold cache right after sessions.list discovers descendants!
      if (i === 3) clearGatewayKeyCacheForTest();
      const s = await readOpenClaw(makeGwReq({ cursor }), opts);
      // Cursor MUST NEVER contain canary keys even while child sessions are pending!
      expect(JSON.stringify(s.cursor)).not.toContain(CANARY_CHILD_KEY);
      expect(JSON.stringify(s.cursor)).not.toContain(CANARY_SIBLING_KEY);
      expect(JSON.stringify(s.cursor)).not.toContain(ROOT_SESSION);
      events.push(...s.events);
      for (const [k, v] of Object.entries(s.gaps)) gaps[k] = (gaps[k] ?? 0) + v;
      cursor = s.cursor;
      if (!s.more) break;
    }

    // Root + child + grandchild queried; sibling & too-deep NEVER queried!
    expect(new Set(queriedAuditKeys)).toEqual(new Set([
      ROOT_SESSION,
      CANARY_CHILD_KEY,
      'agent:dev:subagent:grandchild-2',
    ]));
    expect(queriedAuditKeys).not.toContain(CANARY_SIBLING_KEY);
    expect(queriedAuditKeys).not.toContain('agent:dev:subagent:too-deep-3');
    expect(gaps.lineage_cycle).toBeGreaterThanOrEqual(1);
    expect(gaps.descendant_depth_cap).toBeGreaterThanOrEqual(1);
    expect(events.some(e => e.kind === 'delegation')).toBe(true);
  });

  test('fake CLI subprocess tests structured errors (audit_unavailable, auth, unreachable, malformed) with zero child text leak', async () => {
    const CANARY_SECRET = 'CANARY-CHILD-STDERR-TOKEN-888';
    const fakeCli = join(dir, 'fake-openclaw-errors');
    writeFileSync(fakeCli, `#!${process.execPath}
const argv = process.argv.slice(2);
const method = argv[2];
const mode = process.env.OPENCLAW_GATEWAY_TOKEN;
if (mode === 'mode-audit-missing') {
  console.log(JSON.stringify({ ok: false, gateway: { version: '2026.11.3' }, error: { type: 'gateway_request_error', code: 'METHOD_NOT_FOUND', message: 'unknown method audit.activity.list ' + ${JSON.stringify(CANARY_SECRET)} } }));
  process.exit(1);
}
if (mode === 'mode-audit-disabled') {
  console.log(JSON.stringify({ ok: false, error: { type: 'gateway_request_error', code: 'AUDIT_DISABLED', message: 'logging.audit.enabled is false ' + ${JSON.stringify(CANARY_SECRET)} } }));
  process.exit(1);
}
if (mode === 'mode-auth') {
  console.log(JSON.stringify({ ok: false, error: { type: 'gateway_request_error', code: 'INVALID_REQUEST', message: 'unauthorized ' + ${JSON.stringify(CANARY_SECRET)}, details: { code: 'AUTH_TOKEN_MISMATCH' } } }));
  process.exit(1);
}
if (mode === 'mode-unreachable') {
  console.log(JSON.stringify({ ok: false, error: { type: 'gateway_transport_error', message: 'ECONNREFUSED ' + ${JSON.stringify(CANARY_SECRET)} } }));
  process.exit(1);
}
if (mode === 'mode-bad-shape') {
  console.log(JSON.stringify({ events: 'not-an-array', leak: ${JSON.stringify(CANARY_SECRET)} }));
  process.exit(0);
}
console.error(${JSON.stringify(CANARY_SECRET)});
process.exit(2);
`);
    chmodSync(fakeCli, 0o755);

    const cases: Array<[string, EpisodeSlice['retry']]> = [
      ['mode-audit-missing', 'audit_unavailable'],
      ['mode-audit-disabled', 'audit_unavailable'],
      ['mode-auth', 'auth'],
      ['mode-unreachable', 'unreachable'],
      ['mode-bad-shape', 'failed'],
      ['mode-nonzero-text', 'failed'],
    ];

    for (const [token, expectedRetry] of cases) {
      // Direct transport check: throws GatewayTransportError with ZERO child text
      if (token !== 'mode-bad-shape') {
        const t = cliGatewayTransport({ bin: fakeCli, url: 'ws://127.0.0.1:18789', token, timeoutMs: 2_000, hardDeadlineMs: 5_000, structuredErrors: true });
        const err = await t.call('audit.activity.list', { sessionKey: 'k' }).then(() => null, e => e);
        expect(err).toBeInstanceOf(GatewayTransportError);
        expect(err.message).not.toContain(CANARY_SECRET);
        expect(JSON.stringify(err)).not.toContain(CANARY_SECRET);
      }

      const slice = await readOpenClaw(makeGwReq(), {
        gateway: { bin: fakeCli, url: 'ws://127.0.0.1:18789', token, timeoutMs: 2_000, hardDeadlineMs: 5_000 },
        now: () => NOW,
        includeChatHistoryRefs: true, // MUST NOT fall back to chat.history when audit fails!
      });
      expect(slice.retry).toBe(expectedRetry);
      expect(slice.events).toEqual([]);
      expect(JSON.stringify(slice)).not.toContain(CANARY_SECRET);
    }
  }, 30_000);

  test('enforces hard aggregate deadline on delayed-exit stubborn fake CLI and defers before launch when budget too tight', async () => {
    const stubborn = join(dir, 'fake-openclaw-stubborn');
    const marker = join(dir, 'stubborn-called.log');
    writeFileSync(stubborn, `#!/bin/sh
echo called >> ${JSON.stringify(marker)}
trap '' TERM
sleep 30
`);
    chmodSync(stubborn, 0o755);

    // 1. Budget too tight (< minLaunchBudgetMs) → defers WITHOUT spawning!
    const now0 = Date.now();
    const deferred = await readOpenClaw(makeGwReq({ deadline: now0 + 300 }), {
      gateway: { bin: stubborn, url: 'ws://127.0.0.1:18789', token: 'tok-synthetic-1' },
      now: () => now0,
      minLaunchBudgetMs: 1_500,
    });
    expect(deferred.more).toBe(true);
    expect(deferred.retry).toBeUndefined();
    expect(deferred.events).toEqual([]);
    expect(() => readFileSync(marker, 'utf8')).toThrow();

    // 2. Real delayed-exit stubborn child settles strictly within hard aggregate budget!
    const start = Date.now();
    const slice = await readOpenClaw(makeGwReq({ deadline: start + 2_200 }), {
      gateway: { bin: stubborn, url: 'ws://127.0.0.1:18789', token: 'tok-synthetic-1', timeoutMs: 500, termGraceMs: 250 },
      now: () => Date.now(),
      minLaunchBudgetMs: 1_500,
    });
    const elapsed = Date.now() - start;
    expect(slice.retry).toBe('unreachable');
    expect(slice.events).toEqual([]);
    expect(elapsed).toBeLessThan(3_500);
  }, 30_000);

  test('shrinks page limit boundedly on oversized gateway response and stops as failed if limit=1 still oversized', async () => {
    const loud = join(dir, 'fake-openclaw-oversized');
    writeFileSync(loud, `#!${process.execPath}
const argv = process.argv.slice(2);
const method = argv[2];
const params = JSON.parse(argv[argv.indexOf('--params') + 1]);
if (method === 'sessions.list') {
  console.log(JSON.stringify({ sessions: [], hasMore: false }));
  process.exit(0);
}
const count = params.limit ?? 100;
const events = Array.from({ length: count }, (_, i) => ({
  eventType: params.kind,
  schemaVersion: 1,
  eventId: 'ev-' + params.kind + '-' + i,
  sequence: 100 - i,
  sourceSequence: 100 - i,
  occurredAt: ${Date.parse('2026-12-10T10:00:00.000Z')},
  kind: params.kind,
  action: 'run',
  status: 'succeeded',
  actor: { kind: 'agent', id: 'dev' },
  redaction: { mode: 'metadata', pad: 'x'.repeat(300) },
  agentId: 'dev',
  runId: 'run-' + i,
  sessionKey: params.sessionKey,
  sessionId: 'sess-1',
}));
console.log(JSON.stringify({ events }));
`);
    chmodSync(loud, 0o755);

    // 1. maxBytes=2000: limit=8 is oversized -> shrinks to 4 -> shrinks to 2 -> succeeds!
    let cursor: Record<string, unknown> = {};
    let shrunkCount = 0;
    const events = [];
    for (let i = 0; i < 10; i++) {
      const s = await readOpenClaw(makeGwReq({ cursor, maxEvents: 8, maxBytes: 2_000 }), {
        gateway: { bin: loud, url: 'ws://127.0.0.1:18789', token: 'tok-synthetic-2', timeoutMs: 2_000 },
        now: () => NOW,
      });
      shrunkCount += s.gaps.page_shrunk ?? 0;
      events.push(...s.events);
      cursor = s.cursor;
      if (!s.more) break;
    }
    expect(shrunkCount).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeGreaterThan(0);

    // 2. Unpageable even at limit=1 (maxBytes=100) -> visible stalled gap + retry='failed'
    const stalled = await readOpenClaw(makeGwReq({ maxEvents: 1, maxBytes: 100 }), {
      gateway: { bin: loud, url: 'ws://127.0.0.1:18789', token: 'tok-synthetic-2', timeoutMs: 2_000 },
      now: () => NOW,
    });
    expect(stalled.retry).toBe('failed');
    expect(stalled.more).toBe(false);
    expect(stalled.gaps.unpageable_oversized_response).toBe(1);
  }, 30_000);

  test('flags 30-day producer retention gap and clips 5-minute overlap at live fence', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const transport: GatewayTransport = {
      async call(method, params) {
        if (method === 'audit.activity.list') {
          calls.push(params);
          return { events: [] };
        }
        return { sessions: [], hasMore: false };
      },
    };

    // Range starting 45 days before NOW exceeds 30-day producer retention
    const oldSince = new Date(NOW - 45 * 86_400_000).toISOString();
    const s1 = await readOpenClaw(makeGwReq({ since: oldSince }), { transport, now: () => NOW });
    expect(s1.gaps.producer_retention_exceeded).toBe(1);

    // Incremental live sweep with watermark only 1 minute after fence: overlap MUST NOT cross before since!
    calls.length = 0;
    const fenceMs = NOW - 60_000;
    const watermarkMs = fenceMs + 30_000; // 30s after fence; 5-min overlap would be 4.5m BEFORE fence
    await readOpenClaw(makeGwReq({
      since: new Date(fenceMs).toISOString(),
      until: new Date(NOW).toISOString(),
      cursor: { v: 1, rootKeyHash: opaqueId('gw-root', ROOT_SESSION), watermarkMs },
    }), { transport, now: () => NOW });
    expect(calls[0]!.after).toBe(fenceMs);
  });

  test('optional chat.history structural references extract reset and toolCall without leaking speech text', async () => {
    const CANARY_SPEECH = 'CANARY-CHAT-HISTORY-SPEECH-444';
    const transport: GatewayTransport = {
      async call(method, params) {
        if (method === 'audit.activity.list') return { events: [] };
        if (method === 'sessions.list') return { sessions: [], hasMore: false };
        if (method === 'chat.history') {
          return {
            sessionKey: params.sessionKey,
            sessionId: 'sess-hist-1',
            hasMore: false,
            messages: [
              { role: 'user', content: CANARY_SPEECH, timestamp: Date.parse('2026-12-10T10:00:00.000Z'), __openclaw: { id: 'h-1', seq: 1 } },
              { role: 'system', content: [{ type: 'text', text: CANARY_SPEECH }], timestamp: Date.parse('2026-12-10T10:01:00.000Z'), __openclaw: { id: 'h-2', seq: 2, kind: 'reset' } },
              { role: 'custom', customType: 'run-failed-before-reply', content: CANARY_SPEECH, timestamp: Date.parse('2026-12-10T10:02:00.000Z'), __openclaw: { id: 'h-3', seq: 3 } },
              { role: 'assistant', content: [{ type: 'text', text: CANARY_SPEECH }, { type: 'toolCall', id: 'tc-h1', name: 'read_file' }], timestamp: Date.parse('2026-12-10T10:03:00.000Z'), __openclaw: { id: 'h-4', seq: 4 } },
            ],
          };
        }
        throw new Error('unexpected ' + method);
      },
    };

    let cursor: Record<string, unknown> = {};
    const events = [];
    for (let i = 0; i < 10; i++) {
      const s = await readOpenClaw(makeGwReq({ cursor }), { transport, now: () => NOW, includeChatHistoryRefs: true });
      events.push(...s.events);
      cursor = s.cursor;
      if (!s.more) break;
    }

    expect(events.map(e => [e.kind, e.status])).toEqual([
      ['restart', 'ok'],
      ['run', 'failed'],
      ['tool_call', 'pending'],
    ]);
    expect(events[2]!.call_id).toBe(expectedCallId('tc-h1'));
    expect(events[2]!.tool).toBe('read_file');
    expect(JSON.stringify(events)).not.toContain(CANARY_SPEECH);
  });

  test('file and gateway produce matching opaque session_id and call_id with distinct event_ids for reconciliation', async () => {
    const filePath = join(dir, 'reconcile.jsonl');
    writeFileSync(filePath, [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-phys-shared', timestamp: '2026-12-10T10:00:00.000Z' }),
      JSON.stringify({
        type: 'message', id: 'm-1', timestamp: '2026-12-10T10:01:00.000Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-shared-1', name: 'search_brain' }] },
      }),
    ].join('\n') + '\n');

    const fileSlice = await readOpenClaw({
      scope: SCOPE,
      input: { id: 'oc-file-rec', origin: 'openclaw-file', producer: 'openclaw-prod-a', principal: 'alice-example', path: filePath },
      cursor: {},
      dictionary: DICT,
      maxBytes: 1_048_576,
      maxEvents: 100,
      deadline: NOW + 30_000,
      since: SINCE,
      until: UNTIL,
      live: false,
    }, { now: () => NOW });
    const fileCall = fileSlice.events.find(e => e.kind === 'tool_call')!;

    const gwTransport: GatewayTransport = {
      async call(method, params) {
        if (method === 'audit.activity.list' && params.kind === 'tool_action') {
          return {
            events: [auditEvent({
              eventType: 'tool_action', eventId: 'gw-call-1', sequence: 1, sourceSequence: 1,
              occurredAt: Date.parse('2026-12-10T10:01:00.000Z'), status: 'started',
              sessionId: 'sess-phys-shared', toolCallId: 'call-shared-1', toolName: 'search_brain',
            })],
          };
        }
        if (method === 'audit.activity.list') return { events: [] };
        return { sessions: [], hasMore: false };
      },
    };
    let cursor: Record<string, unknown> = {};
    const gwEvents = [];
    for (let i = 0; i < 6; i++) {
      const s = await readOpenClaw(makeGwReq({ cursor }), { transport: gwTransport, now: () => NOW });
      gwEvents.push(...s.events);
      cursor = s.cursor;
      if (!s.more) break;
    }
    const gwCall = gwEvents.find(e => e.kind === 'tool_call')!;

    expect(fileCall.session_id).toBe(gwCall.session_id);
    expect(fileCall.call_id).toBe(gwCall.call_id);
    expect(fileCall.event_id).not.toBe(gwCall.event_id);
  });
});
