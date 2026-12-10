/**
 * GST-6069 (GST-6023 PR 1A): Red-first fake-HTTP contract tests for thin-client CLI routing:
 *  1. gbrain waiting: engine-free remote open_loops, omits ALL_SOURCES sentinel, forwards
 *     explicit --source as source_id, deterministic client-side render from groups /
 *     no_counterparty / completeness / held when text is redacted (never "No open loops."
 *     when count > 0), exit 1 on stale with host-operator hint (never jobs submit sync),
 *     --stale-ok bypass, and permission denial.
 *  2. gbrain loops: engine-free routing for list, show <id>, done <id>, drop <id>, and
 *     mute|unmute <sender|thread> <value> --source <id>; Agent Operator v1
 *     requires_local_engine (fix.actor=host_admin, fix.next=tell_user_to_run) refusal for
 *     loops drop sender <email> and sourceless loops mute/unmute; denial propagation.
 *  3. gbrain edit: edit_page CLI via runThinClientRouted with inline --edits/--section,
 *     JSON-decoded --edits-file/--section-file (including '-' stdin and relative path via
 *     GBRAIN_CALLER_CWD), pre-RPC XOR + invalid JSON validation (zero RPCs), request_id
 *     minting, write-wait replay, exit-10 pending receipt (--accept-pending exit 0),
 *     stale revision_conflict, and permission denial.
 *  4. gbrain capabilities: CLI routing via runThinClientRouted with default & --ops a,b.
 *  5. gbrain takes search: pure engine-free human formatter (non---json) + --json, and
 *     explicit thin-client usage rejection of --who, --holder, and --semantic (zero RPCs).
 *  6. gbrain recall --query / --budget-tokens: forwards query and budget_tokens unchanged
 *     without manufacturing budget_policy: 'facts_first'; respects --source; handles denial.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliResult } from './helpers/cli-spawn.ts';

interface ToolCallRecord {
  name: string;
  arguments: Record<string, unknown>;
}

type ToolResponder = (
  name: string,
  args: Record<string, unknown>,
  callIndex: number,
) => { isError?: boolean; payload: unknown; meta?: Record<string, unknown>; hang?: boolean };

let server: ReturnType<typeof Bun.serve>;
let home: string;
let callerDir: string;
const calls: ToolCallRecord[] = [];
let responder: ToolResponder = () => ({ payload: {} });

function makeThinHome(baseUrl: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6069-home-'));
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  writeFileSync(
    join(dir, '.gbrain', 'config.json'),
    JSON.stringify({
      engine: 'pglite',
      remote_mcp: {
        issuer_url: baseUrl,
        mcp_url: `${baseUrl}/mcp`,
        oauth_client_id: 'fixture',
        oauth_client_secret: 'fixture',
      },
    }),
  );
  return dir;
}

const BASE_ENV: Record<string, string | undefined> = {
  GBRAIN_NO_BANNER: '1',
  GBRAIN_SOURCE: undefined,
  GBRAIN_BRAIN_ID: undefined,
  GBRAIN_CALLER_CWD: undefined,
  GBRAIN_LAUNCHER_ROOT: undefined,
  GBRAIN_REMOTE_CLIENT_SECRET: undefined,
};

function runThin(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string } = {},
): Promise<CliResult> {
  return runCli(args, {
    home,
    cwd: opts.cwd ?? home,
    env: { ...BASE_ENV, ...opts.env },
    stdin: opts.stdin,
    timeoutMs: 30_000,
  });
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname;
      const base = `http://127.0.0.1:${server.port}`;
      if (path === '/.well-known/oauth-authorization-server') {
        return Response.json({ issuer: base, token_endpoint: `${base}/token` });
      }
      if (path === '/token') {
        return Response.json({
          access_token: 'fixture',
          token_type: 'bearer',
          expires_in: 3600,
          scope: 'read write',
        });
      }
      if (path !== '/mcp' || request.method !== 'POST') {
        return new Response(null, { status: 405 });
      }
      const body = (await request.json()) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
      };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: body.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'gst6069-fixture', version: '0.60.999.0' },
          },
        });
      }
      if (body.method === 'tools/call') {
        const name = body.params?.name ?? '';
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        const idx = calls.length;
        calls.push({ name, arguments: args });
        const reply = responder(name, args, idx);
        if (reply.hang) {
          await new Promise<void>((resolve) => {
            if (request.signal.aborted) { resolve(); return; }
            request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return new Response(null, { status: 499 });
        }
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            ...(reply.isError ? { isError: true } : {}),
            ...(reply.meta ? { _meta: reply.meta } : {}),
            content: [
              {
                type: 'text',
                text: typeof reply.payload === 'string' ? reply.payload : JSON.stringify(reply.payload),
              },
            ],
          },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
    },
  });
  home = makeThinHome(`http://127.0.0.1:${server.port}`);
  callerDir = mkdtempSync(join(tmpdir(), 'gbrain-gst6069-caller-'));
});

afterAll(async () => {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
  rmSync(callerDir, { recursive: true, force: true });
});

beforeEach(() => {
  calls.length = 0;
  responder = () => ({ payload: {} });
});

describe('PR 1A.1: gbrain waiting on thin client', () => {
  test('omits ALL_SOURCES sentinel and renders redacted groups/no_counterparty/held when text is absent', async () => {
    responder = () => ({
      payload: {
        groups: [
          {
            counterparty: 'people/alice-example',
            counterparty_slug: 'people/alice-example',
            counterparty_email: 'alice@example.com',
            source_id: 'gmail-example',
            counterparty_source_id: 'default',
            loop_count: 2,
            oldest_opened_at: '2026-12-01T10:00:00.000Z',
            nearest_due_at: '2026-12-12T00:00:00.000Z',
            loops: [
              {
                id: 101,
                loop_type: 'unanswered_inbound',
                status: 'open',
                summary: 'Waiting on Q4 partnership terms',
                due_at: '2026-12-12T00:00:00.000Z',
                opened_at: '2026-12-01T10:00:00.000Z',
                last_activity_at: '2026-12-08T10:00:00.000Z',
                counterparty_slug: 'people/alice-example',
                counterparty_email: 'alice@example.com',
                detector: 'gmail',
                confidence: 0.95,
                page_slug: 'people/alice-example',
              },
            ],
            loops_omitted: 1,
          },
        ],
        no_counterparty: {
          loop_count: 1,
          by_type: { commitment_owed_by_me: 1 },
          loops: [
            {
              id: 202,
              loop_type: 'commitment_owed_by_me',
              status: 'open',
              summary: 'Send draft memo',
              due_at: null,
              opened_at: '2026-12-05T10:00:00.000Z',
              last_activity_at: '2026-12-09T10:00:00.000Z',
              counterparty_slug: null,
              counterparty_email: null,
              detector: 'llm',
              confidence: 0.9,
              page_slug: null,
            },
          ],
          loops_omitted: 0,
        },
        count: 3,
        truncated: false,
        stale: false,
        sources: [{ id: 'gmail-example', last_sync_at: '2026-12-10T09:00:00.000Z', stale: false }],
        completeness: 'partial',
        held: [
          {
            source_id: 'gmail-example',
            key: 'fixture',
            sender: 'bob@example.com',
            retry_command: 'gbrain sources retry-held gmail-example',
          },
        ],
        no_google_sources: false,
        redacted: true,
        as_of: '2026-12-10T10:00:00.000Z',
      },
    });

    const res = await runThin(['waiting', '--top', '5']);
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('open_loops');
    expect(calls[0]!.arguments.source_id).toBeUndefined();
    expect(calls[0]!.arguments.all_sources).toBeUndefined();
    expect(calls[0]!.arguments.limit).toBe(5);
    expect(res.stdout).not.toContain('No open loops.');
    expect(res.stdout).toContain('people/alice-example');
    expect(res.stdout).toContain('Waiting on Q4 partnership terms');
    expect(res.stdout).toContain('+1 more');
    expect(res.stdout).toContain('No counterparty');
    expect(res.stdout).toContain('Send draft memo');
    expect(res.stdout).toContain('Coverage is partial');
    expect(res.stdout).toContain('fixture');
  });

  test('forwards explicit --source <id> as source_id and supports --json', async () => {
    responder = () => ({
      payload: {
        groups: [],
        no_counterparty: null,
        count: 0,
        truncated: false,
        stale: false,
        sources: [{ id: 'gmail-example', last_sync_at: '2026-12-10T09:00:00.000Z', stale: false }],
        completeness: 'complete',
        held: [],
        no_google_sources: false,
        redacted: true,
        as_of: '2026-12-10T10:00:00.000Z',
      },
    });

    const res = await runThin(['waiting', '--source', 'gmail-example', '--json']);
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.arguments.source_id).toBe('gmail-example');
    const doc = JSON.parse(res.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.count).toBe(0);
  });

  test('stale waiting exits 1 with host-operator sync hint (never jobs submit sync); --stale-ok bypasses', async () => {
    responder = () => ({
      payload: {
        groups: [
          {
            counterparty: 'people/alice-example',
            loop_count: 1,
            nearest_due_at: null,
            loops: [
              {
                id: 55,
                loop_type: 'unanswered_inbound',
                status: 'open',
                summary: 'Follow up on intro',
                due_at: null,
                last_activity_at: '2026-12-07T10:00:00.000Z',
                page_slug: null,
              },
            ],
            loops_omitted: 0,
          },
        ],
        no_counterparty: null,
        count: 1,
        stale: true,
        sources: [{ id: 'gmail-example', last_sync_at: '2026-12-08T00:00:00.000Z', stale: true }],
        completeness: 'complete',
        held: [],
        no_google_sources: false,
        redacted: true,
        as_of: '2026-12-10T10:00:00.000Z',
      },
    });

    const staleHuman = await runThin(['waiting']);
    expect(staleHuman.exitCode).toBe(1);
    expect(staleHuman.stderr).toContain('brain host');
    expect(staleHuman.stderr).toContain('gbrain sync --source gmail-example');
    expect(staleHuman.stderr).toContain('--stale-ok');
    expect(staleHuman.stderr).not.toContain('jobs submit sync');

    const staleJson = await runThin(['waiting', '--json']);
    expect(staleJson.exitCode).toBe(1);
    const staleDoc = JSON.parse(staleJson.stdout);
    expect(staleDoc.ok).toBe(false);
    expect(staleDoc.status).toBe('stale');
    expect(staleDoc.next_action.actor).toBe('host_admin');
    expect(staleDoc.next_action.next).toBe('tell_user_to_run');
    expect(staleDoc.next_action.command).toBe('gbrain sync --source gmail-example');
    expect(JSON.stringify(staleDoc)).not.toContain('jobs submit sync');

    const bypass = await runThin(['waiting', '--stale-ok']);
    expect(bypass.exitCode).toBe(0);
    expect(bypass.stdout).toContain('Follow up on intro');
    expect(bypass.stdout).toContain('out of date');
  });

  test('never prints "No open loops." when count > 0 even if groups and no_counterparty are empty', async () => {
    responder = () => ({
      payload: {
        groups: [],
        no_counterparty: null,
        count: 2,
        truncated: false,
        stale: false,
        sources: [{ id: 'gmail-example', last_sync_at: '2026-12-10T09:00:00.000Z', stale: false }],
        completeness: 'complete',
        held: [],
        no_google_sources: false,
        redacted: true,
        as_of: '2026-12-10T10:00:00.000Z',
      },
    });
    const res = await runThin(['waiting']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain('No open loops');
    expect(res.stdout).toContain('2 open loop(s)');
  });

  test('propagates remote permission_denied cleanly on waiting', async () => {
    responder = () => ({
      isError: true,
      payload: {
        error: 'permission_denied',
        code: 'permission_denied',
        message: "open_loops: source 'secret-src' is outside your granted sources",
      },
    });
    const res = await runThin(['waiting', '--source', 'secret-src', '--json']);
    expect(res.exitCode).not.toBe(0);
    const doc = JSON.parse(res.stdout);
    expect(doc.code).toBe('permission_denied');
  });
});

describe('PR 1A.2: gbrain loops on thin client', () => {
  test('routes list, show, done, drop, and mute/unmute with --source over MCP engine-free', async () => {
    responder = (name, args) => {
      if (name === 'open_loops' && args.id === 42) {
        return {
          payload: {
            loops: [{ id: 42, loop_type: 'unanswered_inbound', status: 'open', summary: 'Reply to Alice', due_at: '2026-12-11T00:00:00.000Z' }],
            count: 1,
            truncated: false,
          },
        };
      }
      if (name === 'open_loops') {
        return {
          payload: {
            loops: [{ id: 42, loop_type: 'unanswered_inbound', status: 'open', summary: 'Reply to Alice', due_at: '2026-12-11T00:00:00.000Z' }],
            count: 1,
            truncated: false,
          },
        };
      }
      if (name === 'loops_close') {
        return { payload: { closed: true, id: args.id, status: args.status, fact_expired: false, retryable: false } };
      }
      if (name === 'loops_mute') {
        return {
          payload: {
            muted: true,
            closed: [42],
            undo_command: `gbrain loops unmute ${args.kind} ${args.value} --source ${args.source_id}`,
          },
        };
      }
      if (name === 'loops_unmute') {
        return {
          payload: {
            removed: true,
            requeued: [42],
            unverifiable: [],
            undo_command: `gbrain loops mute ${args.kind} ${args.value} --source ${args.source_id}`,
          },
        };
      }
      return { payload: {} };
    };

    const listRes = await runThin(['loops', 'list', '--status', 'open']);
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain('#42');
    expect(listRes.stdout).toContain('Reply to Alice');
    expect(calls[0]!.name).toBe('open_loops');
    expect(calls[0]!.arguments.source_id).toBeUndefined();

    const showRes = await runThin(['loops', 'show', '42', '--json']);
    expect(showRes.exitCode).toBe(0);
    expect(JSON.parse(showRes.stdout).loop.id).toBe(42);
    expect(calls[1]!.name).toBe('open_loops');
    expect(calls[1]!.arguments.id).toBe(42);
    expect(calls[1]!.arguments.source_id).toBeUndefined();

    const doneRes = await runThin(['loops', 'done', '42', '--note', 'replied']);
    expect(doneRes.exitCode).toBe(0);
    expect(doneRes.stdout).toContain('Loop 42 done.');
    expect(calls[2]).toEqual({ name: 'loops_close', arguments: { id: 42, status: 'done', note: 'replied' } });

    const dropRes = await runThin(['loops', 'drop', '42', '--source', 'gmail-example']);
    expect(dropRes.exitCode).toBe(0);
    expect(dropRes.stdout).toContain('Loop 42 dropped.');
    expect(calls[3]).toEqual({ name: 'loops_close', arguments: { id: 42, status: 'dropped', source_id: 'gmail-example' } });

    const muteRes = await runThin(['loops', 'mute', 'sender', 'alerts@example.com', '--source', 'gmail-example']);
    expect(muteRes.exitCode).toBe(0);
    expect(muteRes.stdout).toContain('Muted sender alerts@example.com');
    expect(calls[4]).toEqual({ name: 'loops_mute', arguments: { kind: 'sender', value: 'alerts@example.com', source_id: 'gmail-example' } });

    const unmuteRes = await runThin(['loops', 'unmute', 'thread', 'thr-99', '--source', 'gmail-example']);
    expect(unmuteRes.exitCode).toBe(0);
    expect(unmuteRes.stdout).toContain('Unmuted thread thr-99');
    expect(calls[5]).toEqual({ name: 'loops_unmute', arguments: { kind: 'thread', value: 'thr-99', source_id: 'gmail-example' } });
  });

  test('refuses loops drop sender and sourceless loops mute/unmute with Agent Operator v1 requires_local_engine', async () => {
    const dropSender = await runThin(['loops', 'drop', 'sender', 'alerts@example.com', '--json']);
    expect(dropSender.exitCode).not.toBe(0);
    const dropEnv = JSON.parse(dropSender.stdout);
    expect(dropEnv.code).toBe('requires_local_engine');
    expect(dropEnv.fix.actor).toBe('host_admin');
    expect(dropEnv.fix.next).toBe('tell_user_to_run');

    const muteSourceless = await runThin(['loops', 'mute', 'sender', 'alerts@example.com', '--json']);
    expect(muteSourceless.exitCode).not.toBe(0);
    const muteEnv = JSON.parse(muteSourceless.stdout);
    expect(muteEnv.code).toBe('requires_local_engine');
    expect(muteEnv.fix.actor).toBe('host_admin');
    expect(muteEnv.fix.next).toBe('tell_user_to_run');

    const unmuteSourceless = await runThin(['loops', 'unmute', 'thread', 'thr-99', '--json']);
    expect(unmuteSourceless.exitCode).not.toBe(0);
    const unmuteEnv = JSON.parse(unmuteSourceless.stdout);
    expect(unmuteEnv.code).toBe('requires_local_engine');
    expect(unmuteEnv.fix.actor).toBe('host_admin');
    expect(unmuteEnv.fix.next).toBe('tell_user_to_run');

    expect(calls).toHaveLength(0);
  });

  test('propagates remote denial on loops_close', async () => {
    responder = () => ({
      isError: true,
      payload: {
        error: 'permission_denied',
        code: 'permission_denied',
        message: 'loops_close: remote callers need a bound write source',
      },
    });
    const res = await runThin(['loops', 'done', '42', '--json']);
    expect(res.exitCode).not.toBe(0);
    expect(JSON.parse(res.stdout).code).toBe('permission_denied');
  });
});

describe('PR 1A.3: gbrain edit via runThinClientRouted', () => {
  test('decodes --edits-file - from stdin as JSON array and mints request_id', async () => {
    responder = (_name, args) => ({
      payload: {
        slug: args.slug,
        revision: 'rev-2',
        changed: true,
        diff: '-old\n+new',
      },
    });

    const editsJson = JSON.stringify([{ old_text: 'old line', new_text: 'new line' }]);
    const res = await runThin(
      ['edit', 'people/alice-example', '--expected-revision', 'rev-1', '--edits-file', '-', '--json'],
      { stdin: editsJson },
    );
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('edit_page');
    expect(calls[0]!.arguments.slug).toBe('people/alice-example');
    expect(calls[0]!.arguments.expected_revision).toBe('rev-1');
    expect(calls[0]!.arguments.edits).toEqual([{ old_text: 'old line', new_text: 'new line' }]);
    expect(typeof calls[0]!.arguments.request_id).toBe('string');
    expect(calls[0]!.arguments.request_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.parse(res.stdout).revision).toBe('rev-2');
  });

  test('resolves relative --section-file against GBRAIN_CALLER_CWD and sends decoded object', async () => {
    writeFileSync(
      join(callerDir, 'sec.json'),
      JSON.stringify({ heading: 'Status', mode: 'replace', content: 'Updated status body.' }),
    );
    responder = (_name, args) => ({
      payload: { slug: args.slug, revision: 'rev-3', changed: true },
    });

    const res = await runThin(
      ['edit', 'projects/acme-example', '--expected-revision', 'rev-2', '--section-file', './sec.json', '--json'],
      { cwd: home, env: { GBRAIN_CALLER_CWD: callerDir, GBRAIN_LAUNCHER_ROOT: home } },
    );
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('edit_page');
    expect(calls[0]!.arguments.section).toEqual({
      heading: 'Status',
      mode: 'replace',
      content: 'Updated status body.',
    });
  });

  test('enforces edits/section XOR and JSON validation before RPC (zero RPCs sent)', async () => {
    const both = await runThin([
      'edit', 'people/alice-example', '--expected-revision', 'rev-1',
      '--edits', '[{"old_text":"a","new_text":"b"}]',
      '--section', '{"heading":"H","mode":"replace","content":"c"}',
      '--json',
    ]);
    expect(both.exitCode).not.toBe(0);
    expect(JSON.parse(both.stdout).code).toBe('invalid_params');

    const neither = await runThin([
      'edit', 'people/alice-example', '--expected-revision', 'rev-1', '--json',
    ]);
    expect(neither.exitCode).not.toBe(0);
    expect(JSON.parse(neither.stdout).code).not.toBe('unknown_command');

    const dupEdits = await runThin(
      [
        'edit', 'people/alice-example', '--expected-revision', 'rev-1',
        '--edits', '[{"old_text":"a","new_text":"b"}]',
        '--edits-file', '-',
        '--json',
      ],
      { stdin: '[{"old_text":"a","new_text":"b"}]' },
    );
    expect(dupEdits.exitCode).not.toBe(0);
    expect(JSON.parse(dupEdits.stdout).code).toBe('invalid_params');

    const badJson = await runThin(
      ['edit', 'people/alice-example', '--expected-revision', 'rev-1', '--edits-file', '-', '--json'],
      { stdin: 'not-valid-json' },
    );
    expect(badJson.exitCode).not.toBe(0);
    expect(JSON.parse(badJson.stdout).code).toBe('invalid_params');

    const wrongShape = await runThin(
      ['edit', 'people/alice-example', '--expected-revision', 'rev-1', '--edits-file', '-', '--json'],
      { stdin: '{"old_text":"a","new_text":"b"}' },
    );
    expect(wrongShape.exitCode).not.toBe(0);
    expect(JSON.parse(wrongShape.stdout).code).toBe('invalid_params');

    expect(calls).toHaveLength(0);
  });

  test('surfaces stale revision_conflict and permission_denied cleanly', async () => {
    responder = () => ({
      isError: true,
      payload: {
        error: 'revision_conflict',
        code: 'revision_conflict',
        message: 'Page people/alice-example changed since rev-1 (current rev-9).',
        suggestion: 'Re-read with get_page and retry edit_page with expected_revision rev-9.',
      },
    });
    const stale = await runThin([
      'edit', 'people/alice-example', '--expected-revision', 'rev-1',
      '--edits', '[{"old_text":"a","new_text":"b"}]',
      '--json',
    ]);
    expect(stale.exitCode).not.toBe(0);
    const staleDoc = JSON.parse(stale.stdout);
    expect(staleDoc.code).toBe('revision_conflict');

    responder = () => ({
      isError: true,
      payload: {
        error: 'permission_denied',
        code: 'permission_denied',
        message: 'edit_page denied by slug fence',
      },
    });
    const denied = await runThin([
      'edit', 'people/alice-example', '--expected-revision', 'rev-9',
      '--edits', '[{"old_text":"a","new_text":"b"}]',
      '--json',
    ]);
    expect(denied.exitCode).not.toBe(0);
    expect(JSON.parse(denied.stdout).code).toBe('permission_denied');
  });

  test('preserves request_id across write-wait replay and exits 10 on pending receipt', async () => {
    responder = (_name, args) => ({
      payload: {
        status: 'pending',
        receipt: {
          request_id: args.request_id,
          state: 'queued',
          retry_after_ms: 50,
        },
      },
    });

    const pending = await runThin([
      '--wait', '0',
      'edit', 'people/alice-example', '--expected-revision', 'rev-1',
      '--edits', '[{"old_text":"a","new_text":"b"}]',
      '--json',
    ]);
    expect(pending.exitCode).toBe(10);
    const doc = JSON.parse(pending.stdout);
    expect(doc.state).toBe('queued');
    expect(doc.request_id).toBe(calls[0]!.arguments.request_id);
    expect(doc.poll_command).toContain('write-request');

    // Replay within --wait window reuses the exact same request_id and exits 0 when committed
    calls.length = 0;
    responder = (_name, args, idx) =>
      idx === 0
        ? { payload: { status: 'pending', receipt: { request_id: args.request_id, state: 'queued', retry_after_ms: 20 } } }
        : { payload: { slug: args.slug, revision: 'rev-5', changed: true } };

    const replayed = await runThin([
      '--wait', '2',
      'edit', 'people/alice-example', '--expected-revision', 'rev-1',
      '--edits', '[{"old_text":"a","new_text":"b"}]',
      '--json',
    ]);
    expect(replayed.exitCode).toBe(0);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0]!.arguments.request_id).toBe(calls[1]!.arguments.request_id);
    expect(JSON.parse(replayed.stdout).revision).toBe('rev-5');
  });
});

describe('PR 1A.4: gbrain capabilities via runThinClientRouted', () => {
  test('routes capabilities with --ops comma list and without --ops', async () => {
    responder = (_name, args) => ({
      payload: {
        transport: 'http',
        ops: ((args.ops as string[] | undefined) ?? ['policy_check', 'agent_policy', 'capabilities']).map((op) => ({
          op,
          served: true,
          listed: true,
          granted: true,
          callable: true,
        })),
      },
    });

    const res = await runThin(['capabilities', '--ops', 'query,edit_page', '--json']);
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('capabilities');
    expect(calls[0]!.arguments.ops).toEqual(['query', 'edit_page']);
    const doc = JSON.parse(res.stdout);
    expect(doc.transport).toBe('http');
    expect(doc.ops.map((o: { op: string }) => o.op)).toEqual(['query', 'edit_page']);

    const defRes = await runThin(['capabilities', '--json']);
    expect(defRes.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.arguments.ops).toBeUndefined();
  });

  test('propagates remote denial on capabilities', async () => {
    responder = () => ({
      isError: true,
      payload: { error: 'permission_denied', code: 'permission_denied', message: 'capabilities denied' },
    });
    const res = await runThin(['capabilities', '--ops', 'query', '--json']);
    expect(res.exitCode).not.toBe(0);
    expect(JSON.parse(res.stdout).code).toBe('permission_denied');
  });
});

describe('PR 1A.5: gbrain takes search human formatter + --who/--holder/--semantic rejection', () => {
  test('formats hits for humans without --json and prints raw JSON with --json', async () => {
    responder = () => ({
      payload: [
        {
          page_slug: 'companies/acme-example',
          row_num: 3,
          kind: 'take',
          holder: 'world',
          weight: 0.85,
          score: 0.72,
          claim: 'Margins expand after migration',
        },
      ],
    });

    const human = await runThin(['takes', 'search', 'margins', '--limit', '5']);
    expect(human.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('takes_search');
    expect(calls[0]!.arguments).toEqual({ query: 'margins', limit: 5 });
    expect(human.stdout).toContain('companies/acme-example#3 [take • world • w=0.85 • s=0.72]');
    expect(human.stdout).toContain('Margins expand after migration');

    const jsonRes = await runThin(['takes', 'search', 'margins', '--json']);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].page_slug).toBe('companies/acme-example');
  });

  test('explicitly rejects --who, --holder, and --semantic on thin client with zero RPCs', async () => {
    for (const argv of [
      ['takes', 'search', 'margins', '--who', 'alice-example'],
      ['takes', 'search', 'margins', '--holder', 'alice-example'],
      ['takes', 'search', 'margins', '--semantic'],
      ['takes', 'search', 'margins', '--semantic', '--json'],
    ]) {
      const res = await runThin(argv);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout + res.stderr).toMatch(/--who|--holder|--semantic/);
    }
    expect(calls).toHaveLength(0);
  });
});

describe('PR 1A.6: gbrain recall --query / --budget-tokens on thin client', () => {
  test('forwards query and budget_tokens unchanged without manufacturing budget_policy', async () => {
    responder = () => ({
      payload: {
        facts: [
          {
            fact_id: 'f1',
            fact: 'Enterprise tier starts at $500/mo',
            kind: 'fact',
            entity_slug: 'companies/acme-example',
            provenance: 'pricing-notes',
          },
        ],
        results: [
          {
            slug: 'companies/acme-example',
            title: 'Acme Example',
            evidence: 'keyword',
            chunk: 'Pricing notes chunk',
          },
        ],
        budget_tokens: 600,
        budget_used: 120,
        dropped_count: 0,
      },
    });

    const res = await runThin(['recall', '--query', 'pricing', '--budget-tokens', '600', '--json']);
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('recall');
    expect(calls[0]!.arguments.query).toBe('pricing');
    expect(calls[0]!.arguments.budget_tokens).toBe(600);
    expect(calls[0]!.arguments.budget_policy).toBeUndefined();
    const doc = JSON.parse(res.stdout);
    expect(doc.facts).toHaveLength(1);
    expect(doc.results).toHaveLength(1);
  });

  test('forwards explicit --source and propagates denial on recall --query', async () => {
    responder = () => ({
      isError: true,
      payload: {
        error: 'permission_denied',
        code: 'permission_denied',
        message: 'recall denied for source private-src',
      },
    });

    const res = await runThin(['recall', '--query', 'pricing', '--source', 'private-src', '--json']);
    expect(res.exitCode).not.toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.arguments.source_id).toBe('private-src');
    expect(calls[0]!.arguments.budget_policy).toBeUndefined();
    expect(JSON.parse(res.stdout).code).toBe('permission_denied');
  });

  test('forwards --budget-tokens alone without --query or --budget-policy', async () => {
    responder = () => ({
      payload: { facts: [], budget_tokens: 400, budget_used: 0, dropped_count: 0 },
    });
    const res = await runThin(['recall', '--budget-tokens', '400', '--json']);
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.arguments.budget_tokens).toBe(400);
    expect(calls[0]!.arguments.budget_policy).toBeUndefined();
  });

  test('gbrain query --image resolves relative image paths against GBRAIN_CALLER_CWD', async () => {
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    writeFileSync(join(callerDir, 'diagram.png'), pngBytes);
    responder = () => ({ payload: [] });

    const res = await runThin(['query', '--image', './diagram.png', '--json'], {
      cwd: home,
      env: { GBRAIN_CALLER_CWD: callerDir, GBRAIN_LAUNCHER_ROOT: home },
    });
    expect(res.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('query');
    expect(calls[0]!.arguments.image).toBe(pngBytes.toString('base64'));
    expect(calls[0]!.arguments.image_mime).toBe('image/png');
  });

  test('adversarial fixes: edit/capabilities strip json wire key, loops done/drop reject --dry-run, sourceless mute preserves --dry-run, numeric option values never hijack loop id', async () => {
    responder = (name) => {
      if (name === 'edit_page') return { payload: { slug: 'people/alice-example', revision: 2 } };
      if (name === 'capabilities') return { payload: { transport: 'http', ops: [{ op: 'edit_page', available: true }] } };
      return { payload: { closed: true, status: 'done' } };
    };
    const editRes = await runThin(['edit', 'people/alice-example', '--expected-revision', 'rev-1', '--edits-file', '-', '--json'], {
      stdin: JSON.stringify([{ old_text: 'a', new_text: 'b' }]),
    });
    expect(editRes.exitCode).toBe(0);
    expect(calls[0]!.name).toBe('edit_page');
    expect('json' in calls[0]!.arguments).toBe(false);

    const capRes = await runThin(['capabilities', '--ops', 'edit_page', '--json']);
    expect(capRes.exitCode).toBe(0);
    expect(calls[1]!.name).toBe('capabilities');
    expect('json' in calls[1]!.arguments).toBe(false);

    const callsBeforeDry = calls.length;
    const dryDone = await runThin(['loops', 'done', '42', '--dry-run', '--json']);
    expect(dryDone.exitCode).toBe(2);
    expect(dryDone.stdout + dryDone.stderr).toContain('--dry-run');
    expect(calls.length).toBe(callsBeforeDry);

    const muteDry = await runThin(['loops', 'mute', 'sender', 'alerts@example.com', '--dry-run', '--json']);
    expect(muteDry.exitCode).not.toBe(0);
    const muteEnv = JSON.parse(muteDry.stdout);
    expect(muteEnv.code).toBe('requires_local_engine');
    expect(muteEnv.fix.argv).toContain('--dry-run');
    expect(muteEnv.suggestion).toContain('--dry-run');
    expect(calls.length).toBe(callsBeforeDry);

    const numericSrc = await runThin(['loops', 'done', '--source', '123', '--note', '999', '456', '--json']);
    expect(numericSrc.exitCode).toBe(0);
    expect(calls[calls.length - 1]!.name).toBe('loops_close');
    expect(calls[calls.length - 1]!.arguments).toEqual({
      id: 456,
      status: 'done',
      note: '999',
      source_id: '123',
    });

    const callsBeforeNoPos = calls.length;
    const noPos = await runThin(['loops', 'done', '--note', '999']);
    expect(noPos.exitCode).toBe(2);
    expect(calls.length).toBe(callsBeforeNoPos);
  });

  test('pass-3 outside-voice & recall fixes: strict loops flags, host ignored-param/show-id checks, fatal UTF-8 edit decode, recall timeout/malformed --source, takes dash queries', async () => {
    // 1) loops drop --top 3 and drop 3 --source fail with exit 2 and zero RPCs
    const callsBeforeLoops = calls.length;
    const dropTop = await runThin(['loops', 'drop', '--top', '3', '--json']);
    expect(dropTop.exitCode).toBe(2);
    const dropMissingSrc = await runThin(['loops', 'drop', '3', '--source', '--json']);
    expect(dropMissingSrc.exitCode).toBe(2);
    expect(calls.length).toBe(callsBeforeLoops);

    // 2) mixed-version host ignoring source_id fails closed on waiting/loops/recall; loops show matches exact id
    responder = () => ({
      payload: { groups: [], count: 0, stale: false, sources: [], loops: [], facts: [] },
      meta: { warnings: [{ code: 'unknown_param', param: 'source_id' }] },
    });
    const waitIgnored = await runThin(['waiting', '--source', 'gmail-example']);
    expect(waitIgnored.exitCode).not.toBe(0);
    expect(waitIgnored.stdout + waitIgnored.stderr).toContain('source_id');

    const loopsIgnored = await runThin(['loops', 'list', '--source', 'gmail-example']);
    expect(loopsIgnored.exitCode).not.toBe(0);
    expect(loopsIgnored.stdout + loopsIgnored.stderr).toContain('source_id');

    const recallIgnored = await runThin(['recall', '--query', 'pricing', '--source', 'gmail-example']);
    expect(recallIgnored.exitCode).not.toBe(0);
    expect(recallIgnored.stdout + recallIgnored.stderr).toContain('source_id');

    responder = () => ({
      payload: { loops: [{ id: 99, loop_type: 'unanswered_inbound', status: 'open', summary: 'Wrong loop' }] },
    });
    const showMismatch = await runThin(['loops', 'show', '42', '--json']);
    expect(showMismatch.exitCode).toBe(1);
    expect(showMismatch.stdout + showMismatch.stderr).toContain('not_found');

    // 3) invalid UTF-8 bytes in --edits-file file and stdin fail before RPC (no U+FFFD replacement)
    const badUtf8Path = join(callerDir, 'bad-utf8.json');
    writeFileSync(badUtf8Path, Buffer.from([0x5b, 0x7b, 0x22, 0x6f, 0x6c, 0x64, 0x5f, 0x74, 0x65, 0x78, 0x74, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x5d]));
    const callsBeforeUtf8 = calls.length;
    const badFileRes = await runThin(['edit', 'people/alice-example', '--expected-revision', 'rev-1', '--edits-file', badUtf8Path, '--json']);
    expect(badFileRes.exitCode).toBe(2);
    expect(badFileRes.stdout + badFileRes.stderr).toMatch(/invalid UTF-8/i);
    expect(calls.length).toBe(callsBeforeUtf8);

    // 5) recall --query honors --timeout (aborts hanging RPC under --timeout=1s)
    responder = () => ({ payload: { facts: [] }, hang: true });
    const timedOut = await runThin(['--timeout=1s', 'recall', '--query', 'slow-query', '--json']);
    expect(timedOut.exitCode).not.toBe(0);

    // 6) takes search supports dash-prefixed queries and --, rejects unknown -- flags
    responder = () => ({ payload: [] });
    const dashQuery = await runThin(['takes', 'search', '-5%', '--json']);
    expect(dashQuery.exitCode).toBe(0);
    expect(calls[calls.length - 1]!.arguments).toEqual({ query: '-5%' });

    const sepQuery = await runThin(['takes', 'search', '--', '--semantic', '--json']);
    expect(sepQuery.exitCode).toBe(0);
    expect(calls[calls.length - 1]!.arguments).toEqual({ query: '--semantic' });

    const callsBeforeBadTakes = calls.length;
    const badTakesFlag = await runThin(['takes', 'search', '--source', 'foo', 'bar', '--json']);
    expect(badTakesFlag.exitCode).toBe(2);
    expect(calls.length).toBe(callsBeforeBadTakes);

    // 7) recall --query with malformed explicit --source exits 2 cleanly with zero RPCs (no uncaught stack trace)
    const callsBeforeBadSrc = calls.length;
    const badSrc = await runThin(['recall', '--query', 'pricing', '--source', 'Foo_Bar', '--json']);
    expect(badSrc.exitCode).toBe(2);
    expect(badSrc.stderr).toContain('[a-z0-9-]{1,32}');
    expect(calls.length).toBe(callsBeforeBadSrc);
  });

  test('loops and waiting still reject unrelated cli-options flags in flag validation', async () => {
    const { validateCommandFlags } = await import('../src/cli/flag-validation.ts');
    expect(validateCommandFlags('loops', ['done', '5', '--request-id', 'x'])).not.toBeNull();
    expect(validateCommandFlags('waiting', ['--follow'])).not.toBeNull();
  });

  test('no local PGLite scratch store was created in the thin-client home', () => {
    const entries = readdirSync(join(home, '.gbrain'));
    expect(entries.filter((f) => /pglite|brain\.db/i.test(f))).toEqual([]);
  });
});

describe('local recall explicit --source overrides ambient GBRAIN_SOURCE and .gbrain-source', () => {
  test('one-shot --budget-policy and --question honor explicit --source over ambient source selectors', async () => {
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const { parseFlags, oneShotRecallResult } = await import('../src/commands/recall.ts');
    const dotDir = mkdtempSync(join(tmpdir(), 'gbrain-recall-dotfile-'));
    writeFileSync(join(dotDir, '.gbrain-source'), 'source-a\n');
    const eng = new PGLiteEngine();
    await eng.connect({});
    await eng.initSchema();
    try {
      for (const id of ['source-a', 'source-b']) {
        await eng.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
      }
      await eng.insertFact({
        fact: 'Alpha fact lives strictly in source-a',
        kind: 'fact',
        entity_slug: 'acme-example',
        source: 'test',
        visibility: 'world',
      }, { source_id: 'source-a' });
      await eng.insertFact({
        fact: 'Beta fact lives strictly in source-b',
        kind: 'fact',
        entity_slug: 'acme-example',
        source: 'test',
        visibility: 'world',
      }, { source_id: 'source-b' });

      const policyRes = await oneShotRecallResult(
        eng,
        parseFlags(['--budget-policy', 'facts_first', '--source', 'source-b', '--json']),
        { cwd: dotDir, env: 'source-a' },
      );
      expect(policyRes.facts.map((f) => f.fact)).toEqual(['Beta fact lives strictly in source-b']);

      const questionRes = await oneShotRecallResult(
        eng,
        parseFlags(['--question', 'Which fact lives in source-b?', '--source', 'source-b', '--json']),
        { cwd: dotDir, env: '' },
      );
      expect(questionRes.facts.map((f) => f.fact)).toEqual(['Beta fact lives strictly in source-b']);

      const { recallVerbForCaller } = await import('../src/commands/recall.ts');
      const queryRes = await recallVerbForCaller(
        eng,
        ['--query', 'source-b', '--source', 'source-b', '--json'],
        { cwd: dotDir, env: 'source-a' },
      );
      expect(queryRes?.facts.map((f) => f.fact)).toEqual(['Beta fact lives strictly in source-b']);
    } finally {
      await eng.disconnect();
      rmSync(dotDir, { recursive: true, force: true });
    }
  });
});
