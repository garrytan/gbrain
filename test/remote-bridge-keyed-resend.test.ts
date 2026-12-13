/**
 * After a lost answer the stdio bridge told the agent "<tool> is idempotent, so resending the same call once gives
 * one effect" for every write declared idempotent, but it attached a request_id only to journaled persistence
 * mutations. log_action, policy_reserve, correct, forget_fact, household_add, household_mark, promote_guest_note,
 * unwatch and run_skillopt take a request_id and replay it, yet were resent without one: a reservation held its budget twice
 * (an enforced budget then refused the agent's own purchase) and a logged spend counted twice.
 *
 * Protects: the bridge gives each of those writes a request_id, keeps it on a lost answer and says to retry with
 * it (write_outcome_unknown, not a plain resend); on the host a repeat of that request_id is one effect, so an
 * enforced weekly budget holds the amount once and a logged spend counts once.
 * Fails when: the bridge keys only journaled writes, or the lost answer says a plain resend is safe.
 * In-process bridge over an in-memory MCP pair with forward injected; PGLite host.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { RemoteMcpError, type ForwardRemoteToolOptions, type RemoteToolDefs } from '../src/core/mcp-client.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { isPersistenceIpcMutation } from '../src/core/persistence/ipc.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import { withEnv } from './helpers/with-env.ts';

const MCP_URL = 'https://brain.example.invalid/mcp';
const cfg = { engine: 'postgres', remote_mcp: { issuer_url: 'https://brain.example.invalid', mcp_url: MCP_URL,
  oauth_client_id: 'gbrain_cl_example', oauth_client_secret: 'example-secret' } } as unknown as GBrainConfig;
const homes: string[] = [];
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

/** Writes that replay their own request_id but are not journaled persistence mutations. */
const KEYED = OPERATION_MANIFEST
  .filter(op => op.mutating === true && op.params?.request_id !== undefined && op.params.request_id.required !== true
    && !isPersistenceIpcMutation(op.name) && !op.localOnly && !op.cliOnly)
  .map(op => op.name).sort();

type Forward = (c: GBrainConfig, name: string, args: Record<string, unknown>, o: ForwardRemoteToolOptions) => Promise<CallToolResult>;

async function startBridge(forward: Forward) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-bridge-keyed-'));
  homes.push(home);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const tools: RemoteToolDefs = { server: { name: 'gbrain', version: '9.0.0.0' }, tools: KEYED.map(name => ({ name, inputSchema: { type: 'object' as const } })) };
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(cfg, {
    installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, surface: 'full',
    transport: () => serverSide,
    lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {},
      getParentPid: () => 1, probeWatchdog: () => false },
    list: (async () => tools) as never,
    forward: forward as never,
  }));
  const client = new Client({ name: 'bridge-keyed', version: '1' }, { capabilities: {} });
  await client.connect(clientSide);
  return { client, close: () => client.close().catch(() => {}) };
}

const body = (r: unknown) => JSON.parse(((r as CallToolResult).content[0] as { text: string }).text);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('the bridge keys every write that replays a request_id', () => {
  test('the keyed writes are the ones the bridge used to resend bare', () => {
    for (const name of ['log_action', 'policy_reserve', 'forget_fact', 'correct', 'household_add']) expect(KEYED).toContain(name);
    for (const name of ['cancel_write_request', 'watch_write_request']) expect(KEYED).not.toContain(name);
  });

  for (const name of KEYED) {
    test(`${name}: a lost answer keeps the bridge's request_id and says to retry with it`, async () => {
      let sent: Record<string, unknown> = {};
      // forwardRemoteToolCall's shape for a non-journaled write: submission_status, no request_id.
      const b = await startBridge(async (_c, _n, args) => {
        sent = args;
        throw new RemoteMcpError('network', 'socket hang up', { mcp_url: MCP_URL, kind: 'unreachable', submission_status: 'unknown' });
      });
      try {
        const env = body(await b.client.callTool({ name, arguments: { summary: 'example' } }));
        expect(String(sent.request_id)).toMatch(UUID);
        expect(env.code).toBe('write_outcome_unknown');
        expect(env.request_id).toBe(sent.request_id);
        expect(env.retryable).toBe(false);
        expect(env.recovery).toContain(String(sent.request_id));
        expect(env.recovery).not.toContain('is idempotent, so resending');
      } finally { await b.close(); }
    });
  }

  test('a caller-supplied request_id is forwarded unchanged and a dry run gets none', async () => {
    const seen: Record<string, unknown>[] = [];
    const b = await startBridge(async (_c, _n, args) => { seen.push(args); return { content: [{ type: 'text', text: '{"ok":true}' }] }; });
    try {
      const mine = randomUUID();
      await b.client.callTool({ name: 'log_action', arguments: { verb: 'send', summary: 'example', request_id: mine } });
      await b.client.callTool({ name: 'log_action', arguments: { verb: 'send', summary: 'example', dry_run: true } });
      expect(seen[0]!.request_id).toBe(mine);
      expect(seen[1]!.request_id).toBeUndefined();
    } finally { await b.close(); }
  });
});

describe('on the host, the retry the bridge now asks for is one effect', () => {
  let engine: PGLiteEngine;
  const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
  const REMOTE = { remote: true, transport: 'stdio' as const, sourceId: 'default' };
  const actions = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'actions/%' AND deleted_at IS NULL"))[0]!.n);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await applyPolicyChange(engine, { scope: 'owner', change: 'test', probe: owner,
      rules: [{ id: 'grocer-week', verb: 'spend', decision: 'allow', merchant: 'grocer-example', limit: { amount: 150, currency: 'USD' }, window: 'week' }] } as never);
  });
  afterAll(async () => { await engine.disconnect(); });

  test('an enforced 150 USD week budget holds a repeated 100 USD reservation once', async () => {
    await setEnforcement(engine, 'enforced', { probe: owner });
    try {
      const reserve = { verb: 'spend', amount: 100, currency: 'USD', merchant: 'grocer-example', summary: 'Weekly groceries', request_id: randomUUID() };
      const before = await actions();
      const first = await dispatchToolCall(engine, 'policy_reserve', reserve, REMOTE);
      expect(first.isError).toBeFalsy();
      const again = await dispatchToolCall(engine, 'policy_reserve', reserve, REMOTE);
      expect(again.isError).toBeFalsy();
      expect(JSON.stringify(body(again))).not.toContain('policy_budget_exhausted');
      expect(await actions()).toBe(before + 1);
      const check = body(await dispatchToolCall(engine, 'policy_check', { verb: 'spend', amount: 10, currency: 'USD', merchant: 'grocer-example' }, REMOTE));
      expect(check.budgets[0].left).toBe(50);
    } finally { await setEnforcement(engine, 'advisory', { probe: owner }); }
  });

  test('a repeated log_action with its request_id records the spend once', async () => {
    const log = { verb: 'spend', summary: 'Printer ink', spent: 40, currency: 'USD', counterparty: 'grocer-example', estimated: true, request_id: randomUUID() };
    const before = await actions();
    const a = body(await dispatchToolCall(engine, 'log_action', log, REMOTE));
    const b = body(await dispatchToolCall(engine, 'log_action', log, REMOTE));
    expect(b.action_id).toBe(a.action_id);
    expect(b.replayed).toBe(true);
    expect(await actions()).toBe(before + 1);
  });
});
