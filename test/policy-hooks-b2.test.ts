/**
 * Policy hooks part 2 (GST-4183 PR 3c-B part B2; three-features plan items 6 to 14, R2-A, R2-F, R2-N).
 *
 * 1. Protects: a hook-path approval Codex can use (ask, approve, retry once, a second retry asks again, another session
 *    cannot claim it); an input over 64 KB still reaches serve and is gated; a stale advisory copy gates instead of
 *    staying silent; GBRAIN_HOOKS=0 silences only memory; nobody else can write the hook's ledger ids; an asked spend
 *    stays held only while the prompt waits; a post serve misses is spooled and settled once; the snapshot op projects
 *    scopes; the thin-client fetch keeps the copy current; policy setup / policy test; doctor policy_hook_missing.
 * 2. Fails when: any of those lets a gated call through, double counts or drops a spend, or reports protection that is
 *    not there.
 * 3. Real seams: PGLite (repo-less, keyless) and Postgres when DATABASE_URL is set, the real IPC server and client, the
 *    real prefilter under /bin/sh, the real CLI process for the kill switch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
import { ASK_HOLD_MS, hookRequestId, policyHookOnServe } from '../src/core/policy/hook-serve.ts';
import { DEFAULT_TOOL_MAP, matchToolCall, setToolMap } from '../src/core/policy/tool-map.ts';
import { decideFromFile } from '../src/core/policy/hook.ts';
import { buildServedSnapshot, prefilterPath, publishServedPolicy, readServedFile, servedPath, writeServedSnapshot } from '../src/core/policy/served.ts';
import { approveAction, claimApproval, createApprovalRequest, findApprovedRequest, pruneApprovalRecords, releaseClaim, readApprovalRequest, APPROVAL_PENDING_MS, APPROVAL_RETENTION_MS } from '../src/core/policy/approvals.ts';
import { readBrainRef } from '../src/core/brain-ref.ts';
import { replayPostSpool } from '../src/core/policy/post-spool.ts';
import { fetchHostedPolicy, HOSTED_FETCH_INTERVAL_MS, refreshHostedPolicySoon } from '../src/core/policy/hosted.ts';
import { boundHookInput, POLICY_HOOK_MAX_INPUT_BYTES, type PolicyHookRequest } from '../src/core/context/policy-hook-ipc.ts';
import { ensureIpcSecretForConfig, resolveSocketPathForConfig, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { decidePolicyHook, runPolicyHook } from '../src/commands/hook-policy.ts';
import { policySetup, policyTest, describeSetup } from '../src/commands/policy-setup.ts';
import { prefilterScript, syncPolicyHook, type PolicyHookPaths } from '../src/core/setup/policy-hook.ts';
import { runPolicyHookDoctor, POLICY_HOOK_SILENT_MS } from '../src/commands/doctor/checks/policy-hook.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
const localCtx = (engine: BrainEngine, remote = false) => ({ engine, config: { engine: 'pglite' }, remote, dryRun: false, sourceId: 'default',
  logger: { info: () => {}, warn: () => {}, error: () => {} } }) as unknown as OperationContext;
const roots: string[] = [];
const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const r = mkdtempSync(join(tmpdir(), 'gbrain-policy-b2-')); roots.push(r); return r; };

const purge = { tool: 'Bash', input: { command: 'gbrain delete people/alice-example --purge' } };
const send = { tool: 'mcp__mail__send_email', input: { to: 'alice@example.com', subject: 'hello' } };
const req = (phase: 'pre' | 'post', tool: string, input: unknown, extra: Partial<PolicyHookRequest> = {}): PolicyHookRequest =>
  ({ kind: 'policy_hook', protocol: 2, secret: 'x', phase, harness: 'claude-code', tool, input, ...extra } as PolicyHookRequest);
const buy = (merchant: string, amount: number) => ({ amount, currency: 'USD', merchant });
const BUY = 'mcp__shop__purchase_item';

/** Run the real prefilter against a map file; RAN: means it started gbrain (here, cat). */
function prefilter(dir: string, input: unknown, mapFile: string): string {
  const script = join(dir, 'prefilter.sh');
  writeFileSync(script, prefilterScript());
  const r = Bun.spawnSync(['/bin/sh', script, mapFile, '/bin/sh', '-c', 'printf RAN:; cat'], { stdin: Buffer.from(JSON.stringify(input)) });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}

describe('the purge matcher and the input bound', () => {
  test('a purge split by a line continuation or wrapped in a subshell, a command substitution or a group is still a purge', () => {
    for (const command of ['gbrain delete ${SLUG} --purge', 'gbrain delete "$(cat slug.txt)" --purge', 'gbrain delete "${SLUG}" --purge', 'gbrain delete `cat slug.txt` --purge', 'gbrain delete "a;b" --purge', "gbrain delete 'x|y' --purge", 'gbrain delete x \\\n  --purge', 'echo $(gbrain delete x --purge)', 'echo `gbrain delete x --purge`', '{ gbrain delete x --purge; }', '(gbrain delete x --purge)']) {
      expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', { command })?.entry.id).toBe('shell-gbrain-purge');
    }
    expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', { command: '(gbrain delete x) ; ls --purge' })).toBeNull();
  });

  test('an input over 64 KB is cut, marked truncated, keeps its amount, and a truncated input-matcher entry counts as a hit', () => {
    const small = buy('m', 5);
    expect(boundHookInput(small)).toEqual({ input: small });
    const big = { ...buy('m-pad', 5), note: 'x'.repeat(100_000), items: Array.from({ length: 500 }, (_, i) => ({ i })) };
    const cut = boundHookInput(big);
    expect(cut.truncated).toBe(true);
    expect(JSON.stringify(cut.input).length).toBeLessThanOrEqual(POLICY_HOOK_MAX_INPUT_BYTES);
    expect(cut.input).toMatchObject({ amount: 5, currency: 'USD', merchant: 'm-pad' });
    const padded = { command: 'echo ' + 'y'.repeat(2000) + ' && gbrain delete x --purge' };
    const shortened = boundHookInput({ ...padded, pad: 'z'.repeat(70_000) });
    expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', shortened.input)).toBeNull();
    expect(matchToolCall(DEFAULT_TOOL_MAP, 'Bash', shortened.input, true)?.entry.id).toBe('shell-gbrain-purge');
  });
});

describe('GBRAIN_HOOKS=0', () => {
  test('silences the memory events but not the policy hook', () => {
    const home = tmp();
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, '..', 'src', 'cli.ts'), 'hook', 'pre-tool', '--harness', 'codex'], {
      stdin: Buffer.from(JSON.stringify({ tool_name: 'Bash', tool_input: purge.input, tool_use_id: 'kill-1' })),
      env: { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: join(home, '.gbrain'), GBRAIN_HOOKS: '0', GBRAIN_TELEMETRY: '0' }, timeout: 60_000 });
    const out = JSON.parse(r.stdout.toString()).hookSpecificOutput;
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toStartWith('policy_served_missing:');
  }, 90_000);
});

for (const kind of testBackends()) describe('policy hooks part 2 on serve (' + kind + ', repo-less, keyless)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await applyPolicyChange(engine, { scope: 'owner', change: 'test', probe: owner, rules: [
      { id: 'no-purge', verb: 'delete', decision: 'deny' },
      { id: 'send-ask', verb: 'send', decision: 'ask' },
      { id: 'm-ask', verb: 'spend', decision: 'ask', merchant: 'm-ask', limit: { amount: 8, currency: 'USD' }, window: 'day' } as PolicyRule,
      { id: 'm-open', verb: 'spend', decision: 'allow', merchant: 'm-open', approval: 'none' } as PolicyRule,
      { id: 'm-cx', verb: 'spend', decision: 'ask', merchant: 'm-cx', limit: { amount: 8, currency: 'USD' }, window: 'day' } as PolicyRule,
      ...['m-pad', 'm-spool', 'm-late', 'm-crash'].map(m => ({ id: m, verb: 'spend', decision: 'allow', merchant: m, limit: { amount: 8, currency: 'USD' }, window: 'day', approval: 'none' }) as PolicyRule),
    ] });
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const exhausted = async (merchant: string, amount: number, at = new Date()) => !!(await checkPolicy(engine, { verb: 'spend', amount: { amount, currency: 'USD' }, merchant }, ['owner', 'company'],
    { usage: usageLookup(engine, ledgerReader(false), at), now: at })).exhausted;

  test('a stale advisory copy gates: served.json reads stale, the file answer asks, and the prefilter starts gbrain', async () => {
    const home = tmp();
    await publishServedPolicy(engine, { home });
    expect(readFileSync(prefilterPath(home), 'utf8')).toStartWith('#silent-until\t');
    expect(prefilter(home, { tool_name: 'Bash', tool_input: purge.input }, prefilterPath(home))).toBe('');
    await publishServedPolicy(engine, { home, now: new Date(Date.now() - 2 * 24 * 3600_000) });
    const read = readServedFile(home);
    expect(read.state).toBe('stale');
    expect(decideFromFile(read, { harness: 'claude-code', ...purge })).toMatchObject({ decision: 'ask', code: 'policy_served_stale' });
    expect(prefilter(home, { tool_name: 'Bash', tool_input: purge.input }, prefilterPath(home))).toStartWith('RAN:');
    expect(prefilter(home, { tool_name: 'Bash', tool_input: { command: 'ls' } }, prefilterPath(home))).toBe('');
    await setEnforcement(engine, 'enforced', { probe: owner });
    await publishServedPolicy(engine, { home });
    expect(readFileSync(prefilterPath(home), 'utf8')).not.toContain('#silent-until');
  });

  test('request ids starting with hook are the hook\'s alone', async () => {
    for (const request_id of ['hook:t-1', 'hook-late:t-1', 'hook-settle:t-1']) {
      await expect(logAction(localCtx(engine), { verb: 'spend', status: 'done', spent: 1, currency: 'USD', summary: 'x', request_id })).rejects.toMatchObject({ code: 'action_invalid' });
    }
    expect((await logAction(localCtx(engine), { verb: 'send', status: 'done', summary: 'x', request_id: 'hooked-' + randomUUID() })).action_id).toBeDefined();
  });

  test('an input over 64 KB reaches serve through the real socket and its spend is held', async () => {
    const dir = tmp();
    const home = tmp();
    const cfg = { engine: 'pglite' as const, database_path: dir };
    const server = await startResolveIpcServer(resolveSocketPathForConfig(cfg)!, { resolve: async () => null, policy_hook: (r) => policyHookOnServe(engine, null, r) }, { secret: ensureIpcSecretForConfig(cfg)! });
    servers.push(server!);
    let out = '';
    const input = { ...buy('m-pad', 5), note: 'x'.repeat(100_000) };
    const code = await withEnv({ GBRAIN_HOME: home }, () => runPolicyHook('pre-tool', ['--harness', 'claude-code'], { stdin: JSON.stringify({ tool_name: BUY, tool_input: input, tool_use_id: 'pad-1' }),
      write: (s) => { out += s; }, configOverride: cfg as never, home: join(home, '.gbrain'), disableTelemetry: true }));
    expect(code).toBe(0);
    expect(out).toBe('');
    expect(await exhausted('m-pad', 4)).toBe(true);
  });

  test('an asked spend is held while the prompt waits and the hold lapses after 15 minutes', async () => {
    const t0 = new Date();
    const asked = await policyHookOnServe(engine, null, req('pre', BUY, buy('m-ask', 5), { tool_use_id: 'ask-hold-1' }), t0);
    expect(asked).toMatchObject({ decision: 'ask', code: 'policy_ask' });
    expect(asked.action_id).toBeDefined();
    expect(await exhausted('m-ask', 4)).toBe(true);
    expect(await exhausted('m-ask', 4, new Date(t0.getTime() + ASK_HOLD_MS + 60_000))).toBe(false);
  });

  test('a late post after the hold expired, then the agent\'s own log, counts the spend once', async () => {
    const t0 = new Date();
    await policyHookOnServe(engine, null, req('pre', BUY, buy('m-late', 5), { tool_use_id: 'late-2' }), t0);
    const later = new Date(t0.getTime() + HOLD_TTL_MS + 60_000);
    await policyHookOnServe(engine, null, req('post', BUY, buy('m-late', 5), { tool_use_id: 'late-2' }), later);
    await logAction(localCtx(engine), { verb: 'spend', status: 'done', spent: 5, currency: 'USD', estimated: true, counterparty: 'm-late', summary: 'Bought one item', tool_use_id: 'late-2', request_id: randomUUID() }, later);
    expect(await exhausted('m-late', 3, later)).toBe(false);
    expect(await exhausted('m-late', 4, later)).toBe(true);
  });

  test('Codex: ask with an approval request, approve, the same call retried once runs, a second retry asks again, another session cannot claim it', async () => {
    const codex = (session: string, input: unknown = send.input) => policyHookOnServe(engine, null, req('pre', send.tool, input, { harness: 'codex', session, tool_use_id: randomUUID() }));
    const idOf = (reason?: string) => /Approval request: ([^.\s]+)\./.exec(reason ?? '')?.[1];
    const first = await codex('s1');
    expect(first).toMatchObject({ decision: 'ask', code: 'policy_ask' });
    const id = idOf(first.reason)!;
    expect(id).toBeDefined();
    expect(first.reason).toContain('gbrain policy approve ' + id);
    expect(idOf((await codex('s1')).reason)).toBe(id);
    await approveAction(engine, id, { probe: owner });
    const other = await codex('s2');
    expect(other.decision).toBe('ask');
    expect(idOf(other.reason)).not.toBe(id);
    expect(idOf((await codex('s1', { ...send.input, subject: 'changed' })).reason)).not.toBe(id);
    expect((await codex('s1')).decision).toBe('none');
    const again = await codex('s1');
    expect(again.decision).toBe('ask');
    expect(idOf(again.reason)).not.toBe(id);
    const claude = await policyHookOnServe(engine, null, req('pre', send.tool, send.input, { tool_use_id: 'cc-1' }));
    expect(claude.decision).toBe('ask');
    expect(claude.reason).not.toContain('Approval request');
  });

  test('Codex: an approved spend retried once is held and runs; an input too large to bind gets no approval request', async () => {
    const codexBuy = (session: string, input: unknown, id: string = randomUUID()) => policyHookOnServe(engine, null, req('pre', BUY, input, { harness: 'codex', session, tool_use_id: id }));
    const first = await codexBuy('s9', buy('m-cx', 5));
    const id = /Approval request: ([^.\s]+)\./.exec(first.reason ?? '')?.[1]!;
    await approveAction(engine, id, { probe: owner });
    const ran = await codexBuy('s9', buy('m-cx', 5), 'cx-run');
    expect(ran.decision).toBe('none');
    expect(ran.action_id).toBeDefined();
    expect(await exhausted('m-cx', 4)).toBe(true);
    const big = boundHookInput({ ...send.input, body: 'x'.repeat(100_000) });
    const refused = await policyHookOnServe(engine, null, req('pre', send.tool, big.input, { harness: 'codex', session: 's9', tool_use_id: randomUUID(), truncated: true }));
    expect(refused).toMatchObject({ decision: 'ask', code: 'policy_ask' });
    expect(refused.reason).not.toContain('Approval request');
    expect(refused.reason).toContain('too large');
  });

  test('a truncated spend whose amount was cut away asks instead of running unheld', async () => {
    const id = randomUUID();
    const r = await policyHookOnServe(engine, null, req('pre', BUY, { merchant: 'm-open' }, { tool_use_id: id, truncated: true }));
    expect(r).toMatchObject({ decision: 'ask', code: 'policy_ask' });
    expect(r.reason).toContain('too large');
    expect(await policyHookOnServe(engine, null, req('pre', BUY, { merchant: 'm-open' }, { tool_use_id: randomUUID() }))).toMatchObject({ decision: 'none' });
  });

  test('a truncated spend whose amount string was cut asks instead of counting the cut prefix', async () => {
    const padded = boundHookInput({ amount: '0'.repeat(1100) + '5000', currency: 'USD', merchant: 'm-open', pad: 'x'.repeat(70_000) });
    expect(padded.truncated).toBe(true);
    expect(matchToolCall(DEFAULT_TOOL_MAP, BUY, padded.input, true)?.effect.amount).toBeUndefined();
    const r = await policyHookOnServe(engine, null, req('pre', BUY, padded.input, { tool_use_id: randomUUID(), truncated: true }));
    expect(r).toMatchObject({ decision: 'ask', code: 'policy_ask' });
    expect(r.reason).toContain('too large');
  });

  test('a thin client keeps no post spool (nothing would replay it) and dates a fetched copy by its own clock', async () => {
    const home = tmp();
    const thin = { remote_mcp: { issuer_url: 'https://brain.example.com', mcp_url: 'https://brain.example.com/mcp', oauth_client_id: 'c' } } as never;
    const kept = await decidePolicyHook({ configOverride: thin, home, spawnFn: () => {} }, 'post', { harness: 'claude-code', tool: BUY, input: buy('m-spool', 1), tool_use_id: 'thin-1' });
    expect(kept.via).toBe('file');
    expect(existsSync(join(home, 'policy', 'post-spool.jsonl'))).toBe(false);
    const ahead = { ...(await buildServedSnapshot(engine, { scopes: ['company'] })), written_at: new Date(Date.now() + 10 * 60_000).toISOString() };
    expect((await fetchHostedPolicy(thin, { home, call: async () => ahead })).ok).toBe(true);
    expect(readServedFile(home).state).toBe('ok');
  });

  test('a truncated input that two tool-map entries cover asks: the cut cannot tell which entry the full input matched', async () => {
    const shellBuy = { id: 'shell-buy', tools: ['Bash'], verb: 'spend' as const, amount: '/amount', currency: '/currency', merchant: '/merchant', contains: 'shop', match: { pointer: '/command', words: [['shop', 'buy']] } };
    await setEnforcement(engine, 'enforced', { probe: owner });
    await setToolMap(engine, [shellBuy, ...DEFAULT_TOOL_MAP], { probe: owner });
    try {
      const cut = { command: 'gbrain delete x --purge', amount: 1, currency: 'USD', merchant: 'm-open' };
      expect(await policyHookOnServe(engine, null, req('pre', 'Bash', cut, { tool_use_id: randomUUID() }))).toMatchObject({ decision: 'deny', code: 'policy_denied' });
      const r = await policyHookOnServe(engine, null, req('pre', 'Bash', cut, { tool_use_id: randomUUID(), truncated: true }));
      expect(r).toMatchObject({ decision: 'ask', code: 'policy_ask' });
      expect(r.reason).toContain('too large');
    } finally { await setToolMap(engine, [...DEFAULT_TOOL_MAP], { probe: owner }); }
  });

  test('a replay keeps the claimed spool file until its lines settle, and a crashed replay settles each spend once', async () => {
    const home = tmp();
    mkdirSync(join(home, 'policy'), { recursive: true, mode: 0o700 });
    const line = (id: string) => JSON.stringify({ at: new Date().toISOString(), harness: 'claude-code', tool: BUY, input: buy('m-crash', 3), tool_use_id: id });
    await policyHookOnServe(engine, null, req('pre', BUY, buy('m-crash', 3), { tool_use_id: 'crash-1' }));
    await policyHookOnServe(engine, null, req('post', BUY, buy('m-crash', 3), { tool_use_id: 'crash-1' }));
    await policyHookOnServe(engine, null, req('pre', BUY, buy('m-crash', 3), { tool_use_id: 'crash-2' }));
    const leftover = join(home, 'policy', 'post-spool.999999.replaying');
    writeFileSync(leftover, line('crash-1') + '\n' + line('crash-2') + '\n', { mode: 0o600 });
    let durable = true;
    const watched = new Proxy(engine, { get(t, k, rcv) {
      const v = Reflect.get(t, k, rcv);
      if (k !== 'getConfig' || typeof v !== 'function') return typeof v === 'function' ? v.bind(t) : v;
      return (...a: unknown[]) => { durable &&= existsSync(leftover); return (v as (...x: unknown[]) => unknown).apply(t, a); };
    } });
    expect((await replayPostSpool(watched, null, home)).replayed).toBe(2);
    expect(durable).toBe(true);
    expect(existsSync(leftover)).toBe(false);
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('crash-2') })).status).toBe('done');
    expect(await exhausted('m-crash', 2)).toBe(false);
    expect(await exhausted('m-crash', 3)).toBe(true);
  });

  test('a post serve does not answer is spooled and settled once when serve replays it', async () => {
    const home = tmp();
    await policyHookOnServe(engine, null, req('pre', BUY, buy('m-spool', 5), { tool_use_id: 'spool-1' }));
    const kept = await decidePolicyHook({ configOverride: null, home }, 'post', { harness: 'claude-code', tool: BUY, input: buy('m-spool', 5), tool_use_id: 'spool-1' });
    expect(kept).toMatchObject({ decision: 'none', via: 'spool' });
    expect(existsSync(join(home, 'policy', 'post-spool.jsonl'))).toBe(true);
    expect(await replayPostSpool(engine, null, home)).toEqual({ replayed: 1, kept: 0 });
    expect(await replayPostSpool(engine, null, home)).toEqual({ replayed: 0, kept: 0 });
    expect((await getLedgerAction(localCtx(engine), { request_id: hookRequestId('spool-1') })).status).toBe('done');
    expect(await exhausted('m-spool', 3)).toBe(false);
    expect(await exhausted('m-spool', 4)).toBe(true);
  });

  test('a claim given back is the one a retry finds, even after an identical call made a new request meanwhile', async () => {
    const binding = { brain: await readBrainRef(engine), op: 'hook:' + BUY, principal: 'harness:codex|s11', effect: { verb: 'spend' as const }, params_digest: 'd-' + randomUUID(), request_id: null };
    const first = await createApprovalRequest(engine, binding);
    await approveAction(engine, first.id, { probe: owner });
    const claimed = await claimApproval(engine, first.id, binding);
    const meanwhile = await createApprovalRequest(engine, binding);
    expect(meanwhile.id).not.toBe(first.id);
    expect(await releaseClaim(engine, first.id, claimed.claimed_at!)).toBe(true);
    expect((await findApprovedRequest(engine, binding))?.id).toBe(first.id);
  });

  test('old approval records are pruned; recent ones stay', async () => {
    const binding = { brain: await readBrainRef(engine), op: 'delete_page', principal: 'agent|cli', effect: { verb: 'delete' as const }, params_digest: 'd-' + randomUUID(), request_id: null };
    const old = await createApprovalRequest(engine, binding, new Date(Date.now() - APPROVAL_RETENTION_MS - APPROVAL_PENDING_MS - 3600_000));
    const fresh = await createApprovalRequest(engine, { ...binding, params_digest: 'd-' + randomUUID() });
    expect(await pruneApprovalRecords(engine)).toBeGreaterThanOrEqual(1);
    expect(await readApprovalRequest(engine, old.id)).toBeNull();
    expect((await readApprovalRequest(engine, fresh.id))?.id).toBe(fresh.id);
  });

  test('policy_snapshot projects scopes: a remote caller with no owner binding gets only the company policy', async () => {
    const op = operations.find(o => o.name === 'policy_snapshot')!;
    expect(op.scope).toBe('read');
    const local = await op.handler(localCtx(engine), {}) as { scopes: Array<{ scope: string }> };
    expect(local.scopes.map(s => s.scope)).toEqual(['owner', 'company']);
    const remote = await op.handler(localCtx(engine, true), {}) as { scopes: Array<{ scope: string; rules: unknown[] }> };
    expect(remote.scopes.map(s => s.scope)).toEqual(['company']);
  });

  test('a thin client fetches the projected snapshot, keeps the last copy on failure, and starts a fetch at most once a minute', async () => {
    const home = tmp();
    const thin = { remote_mcp: { issuer_url: 'https://brain.example.com', mcp_url: 'https://brain.example.com/mcp', oauth_client_id: 'c' } } as never;
    const snapshot = await buildServedSnapshot(engine, { scopes: ['company'] });
    const fetched = await fetchHostedPolicy(thin, { home, call: async (tool) => { expect(tool).toBe('policy_snapshot'); return snapshot; } });
    expect(fetched).toMatchObject({ ok: true, scopes: ['company'] });
    expect(readServedFile(home).state).toBe('ok');
    const before = readFileSync(servedPath(home), 'utf8');
    expect(await fetchHostedPolicy(thin, { home, call: async () => { throw new Error('offline'); } })).toMatchObject({ ok: false, code: 'policy_publication_failed' });
    expect(await fetchHostedPolicy(thin, { home, call: async () => ({ schema_version: 99 }) })).toMatchObject({ ok: false });
    expect(readFileSync(servedPath(home), 'utf8')).toBe(before);
    const spawned: string[][] = [];
    const spawnFn = (argv: string[]) => { spawned.push(argv); };
    expect(refreshHostedPolicySoon(thin, { home, spawnFn })).toBe(false);
    const later = Date.now() + HOSTED_FETCH_INTERVAL_MS + 60_000;
    expect(refreshHostedPolicySoon(thin, { home, now: later, spawnFn })).toBe(true);
    expect(refreshHostedPolicySoon(thin, { home, now: later + 1000, spawnFn })).toBe(false);
    expect(refreshHostedPolicySoon(thin, { home, now: later + 61_000, spawnFn })).toBe(true);
    expect(spawned.map(a => a.slice(-2))).toEqual([['hook', 'policy-fetch'], ['hook', 'policy-fetch']]);
    expect(refreshHostedPolicySoon({ engine: 'pglite' } as never, { home: tmp(), spawnFn })).toBe(false);
    writeServedSnapshot({ ...snapshot, enforcement: { ...snapshot.enforcement, mode: 'advisory' } }, home);
    expect(readFileSync(prefilterPath(home), 'utf8')).toStartWith('#silent-until\t');
  });

  const hookPaths = (r: string): Required<PolicyHookPaths> => ({ claudeSettings: join(r, 'claude', 'settings.json'), codexHooks: join(r, 'codex', 'hooks.json'),
    codexConfig: join(r, 'codex', 'config.toml'), hookLauncher: join(r, 'launcher', 'gbrain-hook'), policyDir: join(r, 'gbrain', 'policy') });

  test('policy setup: four idempotent steps, protection after a restart, then active; OpenClaw without the plugin is not protected', async () => {
    const r = tmp();
    const paths = hookPaths(r);
    const home = join(r, 'gbrain');
    const dry = await policySetup(engine, { harness: 'codex', dryRun: true, gbrainBin: '/usr/local/bin/gbrain', paths, home, probe: owner });
    expect(existsSync(paths.codexHooks)).toBe(false);
    expect(dry.next).toBeNull();
    const first = await policySetup(engine, { harness: 'claude-code', gbrainBin: '/usr/local/bin/gbrain', paths, home, probe: owner });
    expect(first.steps.map(s => s.step + ':' + s.state)).toEqual(['policy:kept', 'hooks:done', 'enforcement:kept', 'served:done']);
    expect(first).toMatchObject({ protection: 'restart', enforcement: 'enforced', next: null });
    expect(describeSetup(first)).toContain('start a new session');
    const again = await policySetup(engine, { harness: 'claude-code', gbrainBin: '/usr/local/bin/gbrain', paths, home, probe: owner });
    expect(again.steps.find(s => s.step === 'hooks')!.state).toBe('kept');
    expect(again.protection).toBe('active');
    const oc = await policySetup(engine, { harness: 'openclaw', gbrainBin: '/usr/local/bin/gbrain', paths, home, probe: owner, openclawPlugin: () => null });
    expect(oc.protection).toBe('not_active');
    expect(oc.steps.find(s => s.step === 'hooks')).toMatchObject({ state: 'pending', next: ['gbrain', 'setup', 'openclaw'] });
    expect(oc.next).toEqual(['gbrain', 'policy', 'setup', '--harness', 'openclaw']);
    expect((await policySetup(engine, { harness: 'openclaw', gbrainBin: '/usr/local/bin/gbrain', paths, home, probe: owner, openclawPlugin: () => 11 })).protection).toBe('not_active');
  });

  test('policy test shows the hook answer with serve and from the file, and changes nothing', async () => {
    const home = tmp();
    const t = await policyTest(engine, { tool: purge.tool, input: purge.input, harness: 'codex', home });
    expect(t.mapped).toEqual({ entry: 'shell-gbrain-purge', verb: 'delete' });
    expect(t.serve).toMatchObject({ decision: 'deny', code: 'policy_denied' });
    expect(t.file).toMatchObject({ state: 'missing', code: 'policy_served_missing' });
    expect(JSON.parse(t.output).hookSpecificOutput.permissionDecision).toBe('deny');
    const quiet = await policyTest(engine, { tool: 'Read', input: {}, harness: 'claude-code', home });
    expect(quiet.mapped).toBeNull();
    expect(quiet.output).toBe('');
    expect(existsSync(join(home, 'policy'))).toBe(false);
  });

  test('doctor policy_hook_missing: a harness here without the hook warns, a wired hook passes, and a hook unused for 7 days reads silent', async () => {
    const r = tmp();
    const paths = hookPaths(r);
    const ctx = { engine } as unknown as DoctorContext;
    await setEnforcement(engine, 'enforced', { probe: owner });
    mkdirSync(join(r, 'claude'), { recursive: true });
    const missing = (await runPolicyHookDoctor(ctx, Date.now(), paths))[0]!;
    expect(missing).toMatchObject({ name: 'policy_hook_missing', status: 'warn' });
    expect(missing.message).toStartWith('policy_hook_missing:');
    expect((missing.fix as { argv: string[] }).argv).toEqual(['gbrain', 'policy', 'setup', '--harness', 'claude-code']);
    syncPolicyHook({ harness: 'claude-code', enforcement: { enforced: true, proven: true, brain: null }, gbrainBin: '/usr/local/bin/gbrain', paths, rerun: 'gbrain policy setup --harness claude-code' });
    expect((await runPolicyHookDoctor(ctx, Date.now(), paths))[0]!.status).toBe('ok');
    const week = Date.now() + POLICY_HOOK_SILENT_MS + 3600_000;
    const silent = (await runPolicyHookDoctor(ctx, week, paths))[0]!;
    expect(silent.status).toBe('warn');
    expect(silent.message).toStartWith('policy_hook_silent:');
    const seen = join(paths.policyDir, 'seen-claude-code');
    expect(Bun.spawnSync(['/bin/sh', join(paths.policyDir, 'prefilter.sh'), join(paths.policyDir, 'prefilter.tsv'), 'gbrain', 'hook', 'pre-tool', '--harness', 'claude-code'], { stdin: Buffer.from('{"tool_name":"Read"}') }).exitCode).toBe(0);
    expect(existsSync(seen)).toBe(true);
    utimesSync(seen, week / 1000, week / 1000);
    expect((await runPolicyHookDoctor(ctx, week, paths))[0]!.status).toBe('ok');
    await setEnforcement(engine, 'advisory', { probe: owner });
    expect((await runPolicyHookDoctor(ctx, Date.now(), { ...paths, claudeSettings: join(r, 'none', 'settings.json') }))[0]!.status).toBe('ok');
  });
});
