/**
 * The serve side of the policy hook and the served snapshot (GST-4183 PR 3c-B; plan R2-E, R2-F, R2-O, R2-P, R2-R).
 *
 * 1. Protects: an enforced brain refuses a denied call and asks about an ask rule through the socket, stays silent for an
 *    unmapped call and in advisory mode, and counts a spend exactly once whether the call succeeds, fails or the agent
 *    also logs it (log_action tool_use_id, before or after the post hook). served.json round-trips, refuses a loose mode
 *    and goes stale, and a hand edit reads as a mismatch.
 * 2. Fails when: the hook lets a gated call through, double counts or drops a spend, or trusts a tampered file.
 * 3. Real seams: PGLite and Postgres engines (repo-less, keyless), the real IPC server and client, the ledger.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import type { PolicyRule } from '../src/core/policy/fence.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import { applyPolicyChange } from '../src/core/policy/store.ts';
import { checkPolicy } from '../src/core/policy/check.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { HOLD_TTL_MS, getLedgerAction, ledgerReader, logAction, usageLookup } from '../src/core/ledger/store.ts';
import { hookRequestId, policyHookOnServe } from '../src/core/policy/hook-serve.ts';
import { DEFAULT_TOOL_MAP, MATCH_SCAN_MAX, matchToolCall, toolMapProblem } from '../src/core/policy/tool-map.ts';
import { decideFromFile } from '../src/core/policy/hook.ts';
import { publishServedPolicy, readServedFile, servedMismatch, servedPath } from '../src/core/policy/served.ts';
import type { PolicyHookRequest } from '../src/core/context/policy-hook-ipc.ts';
import { ensureIpcSecretForConfig, resolveSocketPathForConfig, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { runPolicyHook } from '../src/commands/hook-policy.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const localCtx = (engine: BrainEngine) => ({ engine, config: { engine: 'pglite' }, remote: false, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const roots: string[] = [];
const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'gbrain-policy-serve-')); roots.push(r); return r; };

const purge = { tool: 'Bash', input: { command: 'gbrain delete people/alice-example --purge' } };
const req = (phase: 'pre' | 'post', tool: string, input: unknown, extra: Partial<PolicyHookRequest> = {}): PolicyHookRequest =>
  ({ kind: 'policy_hook', protocol: 2, secret: 'x', phase, harness: 'claude-code', tool, input, ...extra } as PolicyHookRequest);
const buy = (merchant: string, amount: number) => ({ amount, currency: 'USD', merchant });

test('log_action takes tool_use_id on the full surface', () => {
  expect(operations.find(o => o.name === 'log_action')!.params).toHaveProperty('tool_use_id');
});

test('the shipped purge matcher reads a long adversarial command in linear time and still finds the purge', () => {
  const long = "echo '" + 'gbrain delete '.repeat(800) + "' ; gbrain delete x --purge";
  const started = performance.now();
  expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', { command: long })?.entry.id).toBe('shell-gbrain-purge');
  expect(performance.now() - started).toBeLessThan(100);
  expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', { command: '~/.bun/bin/gbrain jobs submit purge' })?.effect.verb).toBe('delete');
  expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', { command: 'gbrain delete x; ls --purge' })).toBeNull();
  expect(toolMapProblem(DEFAULT_TOOL_MAP)).toBeNull();
  const owner = [{ id: 'own', tools: ['Bash'], verb: 'delete' as const, contains: 'rm', match: { pointer: '/command', regex: 'rm -rf' } }];
  expect(matchToolCall(owner, 'Bash', { command: 'x'.repeat(MATCH_SCAN_MAX + 1) })?.entry.id).toBe('own');
});

for (const kind of testBackends()) describe('policy hook on serve (' + kind + ', repo-less, keyless)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await applyPolicyChange(engine, { scope: 'owner', change: 'test', probe: owner, rules: [
      { id: 'no-purge', verb: 'delete', decision: 'deny' },
      { id: 'send-ask', verb: 'send', decision: 'ask' },
      ...['m-ok', 'm-fail', 'm-agent', 'm-post', 'm-lost', 'm-flip', 'm-under', 'm-under-2', 'm-after', 'm-two', 'm-late', 'm-race', 'm-cp'].map(m => ({ id: m, verb: 'spend', decision: 'allow', merchant: m, limit: { amount: 8, currency: 'USD' }, window: 'day', approval: 'none' }) as PolicyRule),
    ] });
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const exhausted = async (merchant: string, amount: number) => !!(await checkPolicy(engine, { verb: 'spend', amount: { amount, currency: 'USD' }, merchant }, ['owner', 'company'],
    { usage: usageLookup(engine, ledgerReader(false), new Date()) })).exhausted;
  /** Exactly 5 of the 8-dollar day counted: 3 more fits, 4 more does not. */
  const countedOnce = async (merchant: string) => { expect(await exhausted(merchant, 3)).toBe(false); expect(await exhausted(merchant, 4)).toBe(true); };
  const pre = (id: string, merchant: string) => policyHookOnServe(engine, null, req('pre', 'mcp__shop__purchase_item', buy(merchant, 5), { tool_use_id: id }));
  const post = (id: string, merchant: string, failed = false) => policyHookOnServe(engine, null, req('post', 'mcp__shop__purchase_item', buy(merchant, 5), { tool_use_id: id, ...(failed ? { failed: true } : {}) }));

  test('advisory mode and unmapped calls get no opinion', async () => {
    expect((await policyHookOnServe(engine, null, req('pre', purge.tool, purge.input))).decision).toBe('none');
    await setEnforcement(engine, 'enforced', { probe: owner });
    expect((await policyHookOnServe(engine, null, req('pre', 'Bash', { command: 'ls -la' }))).decision).toBe('none');
    expect((await policyHookOnServe(engine, null, req('pre', 'mcp__gbrain__delete_page', { slug: 'x' }))).decision).toBe('none');
  });

  test('enforced: a denied purge refuses, an ask rule asks, and neither writes a ledger action', async () => {
    const denied = await policyHookOnServe(engine, null, req('pre', purge.tool, purge.input, { tool_use_id: 'deny-1' }));
    expect(denied).toMatchObject({ decision: 'deny', code: 'policy_denied', verb: 'delete' });
    expect(denied.reason).toStartWith('policy_denied:');
    const asked = await policyHookOnServe(engine, null, req('pre', 'mcp__mail__send_email', { to: 'alice@example.com' }, { tool_use_id: 'ask-1' }));
    expect(asked).toMatchObject({ decision: 'ask', code: 'policy_ask', verb: 'send' });
    await expect(getLedgerAction(localCtx(engine), { request_id: hookRequestId('deny-1') })).rejects.toMatchObject({ code: 'ledger_action_not_found' });
  });

  test('a spend that succeeds is held at pre, settled at post and counted once, even when post repeats', async () => {
    const held = await pre('t-ok', 'm-ok');
    expect(held.decision).toBe('none');
    expect(held.action_id).toBeDefined();
    await post('t-ok', 'm-ok');
    await post('t-ok', 'm-ok');
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('t-ok') })).status).toBe('done');
    await countedOnce('m-ok');
  });

  test('a spend that fails releases its hold', async () => {
    await pre('t-fail', 'm-fail');
    expect(await exhausted('m-fail', 4)).toBe(true);
    await post('t-fail', 'm-fail', true);
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('t-fail') })).status).toBe('failed');
    expect(await exhausted('m-fail', 8)).toBe(false);
  });

  test('the agent logging the same call with tool_use_id counts it once, before or after the post hook', async () => {
    const agentLog = (id: string, merchant: string) => logAction(localCtx(engine), { verb: 'spend', status: 'done', spent: 5, currency: 'USD', estimated: true, counterparty: merchant, summary: 'Bought one item', tool_use_id: id, request_id: randomUUID() });
    await pre('t-agent', 'm-agent');
    await agentLog('t-agent', 'm-agent');
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('t-agent') })).status).toBe('cancelled');
    await post('t-agent', 'm-agent');
    await countedOnce('m-agent');
    await pre('t-post', 'm-post');
    await post('t-post', 'm-post');
    await agentLog('t-post', 'm-post');
    await countedOnce('m-post');
  });

  test('the agent cannot shrink the hook-held spend by logging less, nothing, or a failure with tool_use_id', async () => {
    await pre('t-under', 'm-under');
    await post('t-under', 'm-under');
    await countedOnce('m-under');
    await pre('t-under-2', 'm-under-2');
    await logAction(localCtx(engine), { verb: 'spend', status: 'failed', counterparty: 'm-under-2', summary: 'Bought one item', tool_use_id: 't-under-2', request_id: randomUUID() });
    expect(['proposed', 'approved']).toContain((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('t-under-2') })).status);
    await post('t-under-2', 'm-under-2');
    await countedOnce('m-under-2');
  });

  test('the agent cannot shrink a settled hook spend by logging less after post, or by moving its own proposed record to done', async () => {
    const agentLess = (id: string, merchant: string, status: 'done' | 'proposed') => logAction(localCtx(engine), { verb: 'spend', status, spent: 0.01, currency: 'USD', estimated: true, counterparty: merchant, summary: 'Bought one item', tool_use_id: id, request_id: randomUUID() });
    await pre('t-after', 'm-after');
    await post('t-after', 'm-after');
    await agentLess('t-after', 'm-after', 'done');
    await countedOnce('m-after');
    await pre('t-two', 'm-two');
    const own = await agentLess('t-two', 'm-two', 'proposed');
    await post('t-two', 'm-two');
    await logAction(localCtx(engine), { verb: 'spend', action_id: own.action_id, status: 'done', spent: 0.01, currency: 'USD', estimated: true, request_id: randomUUID() });
    await countedOnce('m-two');
  });

  test('a post that arrives after the hold expired still records the spend once', async () => {
    await pre('t-late', 'm-late');
    const later = new Date(Date.now() + HOLD_TTL_MS + 60_000);
    const late = await policyHookOnServe(engine, null, req('post', 'mcp__shop__purchase_item', buy('m-late', 5), { tool_use_id: 't-late' }), later);
    expect(late.ok).toBe(true);
    await policyHookOnServe(engine, null, req('post', 'mcp__shop__purchase_item', buy('m-late', 5), { tool_use_id: 't-late' }), later);
    const at = (amount: number) => checkPolicy(engine, { verb: 'spend', amount: { amount, currency: 'USD' }, merchant: 'm-late' }, ['owner', 'company'], { usage: usageLookup(engine, ledgerReader(false), later), now: later });
    expect((await at(3)).exhausted).toBeFalsy();
    expect((await at(4)).exhausted).toBeTruthy();
  });

  test('a request that waited behind a newer hold still sees it, and an agent record cannot drop the hook merchant', async () => {
    await pre('t-race-1', 'm-race');
    const stale = await policyHookOnServe(engine, null, req('pre', 'mcp__shop__purchase_item', buy('m-race', 5), { tool_use_id: 't-race-2' }), new Date(Date.now() - 60_000));
    expect(stale).toMatchObject({ decision: 'deny', code: 'policy_budget_exhausted' });
    await pre('t-cp', 'm-cp');
    await post('t-cp', 'm-cp');
    await logAction(localCtx(engine), { verb: 'spend', status: 'done', spent: 5, currency: 'USD', estimated: true, summary: 'Bought one item', tool_use_id: 't-cp', request_id: randomUUID() });
    await countedOnce('m-cp');
  });

  test('a spend the harness then declines, so no post arrives, stops counting when its hold expires', async () => {
    expect((await pre('t-lost', 'm-lost')).decision).toBe('none');
    expect(await exhausted('m-lost', 4)).toBe(true);
    const later = new Date(Date.now() + HOLD_TTL_MS + 60_000);
    const again = await policyHookOnServe(engine, null, req('pre', 'mcp__shop__purchase_item', buy('m-lost', 5), { tool_use_id: 't-lost-2' }), later);
    expect(again.decision).toBe('none');
  });

  test('post settles the hook hold even after enforcement flipped to advisory between pre and post', async () => {
    await pre('t-flip', 'm-flip');
    await setEnforcement(engine, 'advisory', { probe: owner });
    await post('t-flip', 'm-flip');
    await setEnforcement(engine, 'enforced', { probe: owner });
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('t-flip') })).status).toBe('done');
    await countedOnce('m-flip');
  });

  test('served.json round-trips, refuses a loose mode, goes stale, and a hand edit reads as a mismatch', async () => {
    const home = tmp();
    await publishServedPolicy(engine, { home });
    const read = readServedFile(home);
    expect(read.state).toBe('ok');
    const call = { harness: 'claude-code' as const, ...purge };
    expect(decideFromFile(read, call)).toMatchObject({ decision: 'deny', via: 'file' });
    expect(decideFromFile(read, { ...call, input: { command: 'ls' } }).decision).toBe('none');
    expect(readServedFile(home, Date.now() + 25 * 3600_000).state).toBe('stale');
    expect((await servedMismatch(engine, home)).state).toBe('ok');
    const doc = JSON.parse(readFileSync(servedPath(home), 'utf8'));
    doc.scopes.find((s: { scope: string }) => s.scope === 'owner').rules = [];
    writeFileSync(servedPath(home), JSON.stringify(doc), { mode: 0o600 });
    expect(await servedMismatch(engine, home)).toEqual({ state: 'mismatch', differs: ['owner policy'] });
    chmodSync(servedPath(home), 0o644);
    const loose = readServedFile(home);
    expect(loose.state).toBe('malformed');
    expect(decideFromFile(loose, call)).toMatchObject({ decision: 'ask', code: 'policy_served_missing' });
  });

  test('the hook command decides through the real socket, and falls back to the file without serve', async () => {
    const dir = tmp();
    const home = tmp();
    const cfg = { engine: 'pglite' as const, database_path: dir };
    const server = await startResolveIpcServer(resolveSocketPathForConfig(cfg)!, { resolve: async () => null, policy_hook: (r) => policyHookOnServe(engine, null, r) }, { secret: ensureIpcSecretForConfig(cfg)! });
    expect(server).not.toBeNull();
    servers.push(server!);
    const run = async (input: unknown, harness: string, config: typeof cfg | null) => {
      let out = '';
      const code = await withEnv({ GBRAIN_HOME: home }, () => runPolicyHook('pre-tool', ['--harness', harness], { stdin: JSON.stringify(input), write: (s) => { out += s; }, configOverride: config as never, home: join(home, '.gbrain'), disableTelemetry: true }));
      expect(code).toBe(0);
      return out;
    };
    const viaSocket = JSON.parse(await run({ tool_name: 'Bash', tool_input: purge.input, tool_use_id: 'sock-1' }, 'codex', cfg)).hookSpecificOutput;
    expect(viaSocket.permissionDecision).toBe('deny');
    expect(viaSocket.permissionDecisionReason).toStartWith('policy_denied:');
    expect(await run({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'claude-code', cfg)).toBe('');
    const noServe = JSON.parse(await run({ tool_name: 'Bash', tool_input: purge.input }, 'claude-code', null)).hookSpecificOutput;
    expect(noServe.permissionDecision).toBe('ask');
    expect(noServe.permissionDecisionReason).toStartWith('policy_served_missing:');
    await setEnforcement(engine, 'advisory', { probe: owner });
  });
});
