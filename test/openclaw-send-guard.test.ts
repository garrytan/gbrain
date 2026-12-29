/**
 * GST-4377: the opt-in send guard of the OpenClaw skill-resolver plugin (gbrain setup openclaw --send-guard
 * off|ask|owner-direct, --send-guard-allow <tool>), driven through the generated plugin under Node.
 *
 * Protects: off and an agent that never opted in change nothing; an unlisted tool and GBrain's own tools never ask; ask
 * returns OpenClaw's requireApproval within the gateway's bounds (title 80, description 512, allow-once or deny, two
 * minutes, critical for spend) with no secret or whole body, and fails closed on deny, timeout, cancel and no route;
 * owner-direct passes only a user turn from a verified owner sender by host-derived fields; cron, heartbeat and memory
 * runs ask unless --send-guard-allow names the tool (cron and heartbeat only); a message-tool send passes only into
 * the turn's own conversation; a missing, damaged or newer state asks for an agent that opted in; the agent policy's
 * block wins and two approval requests show one card with the stricter terms; each decision logs metadata only.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENCLAW_SKILL_PLUGIN_CODE_VERSION, openclawSkillLoaderJs } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { describeSendGuardStatus, effectiveSendGuard, normalizeSendGuardToolName, parseSendGuardFlags, readSendGuardOptin, recordSendGuardOptin, SEND_GUARD_LIST, SEND_GUARD_LIST_DIGEST, sendGuardEntry, sendGuardStatus, sendGuardToolNames } from '../src/core/setup/openclaw-send-guard.ts';
import { operations } from '../src/core/operations.ts';
import { removeOpenclawSkillPlugin } from '../src/core/setup/openclaw-skill-plugin.ts';

setDefaultTimeout(120_000);
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function root(): string { const r = mkdtempSync(join(tmpdir(), 'gbrain-send-guard-')); roots.push(r); return r; }

const NODE = Bun.which('node');
const OWNER = '424242';
const STRANGER = '777001';

type Step = { event: Record<string, unknown>; ctx?: Record<string, unknown>; omitAgentId?: boolean; resolve?: string; throwRequester?: boolean } | { rm: string } | { write: [string, string] };

interface Box { r: string; home: string; statePath: string; optinPath: string }

function box(): Box {
  const r = root();
  const home = join(r, 'gbrain');
  mkdirSync(join(home, 'logs'), { recursive: true });
  return { r, home, statePath: join(home, 'openclaw-skill-resolver.json'), optinPath: join(home, 'openclaw-send-guard.json') };
}

function agentState(fields: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, gbrain_version: 'test', library_sha256: '0'.repeat(64), agents: { main: { mode: 'live', catalog: 'openclaw-main', skill_dirs: [], top_k: 3, min_match: 'description', exclude_ids: [], live_fraction: 1, pins_route: 'system', pinned_block: '', pinned_ids: [], owner_sender_ids: [OWNER], ...fields } } });
}

/** Load the generated plugin under Node and run each step through before_tool_call; gbrain itself is a script that prints policyAnswer (null: fails). */
function drive(b: Box, steps: Step[], policy?: { map: string; answer: string | null }): { out: any[]; logs: any[]; policyCalls: number } {
  const plugin = join(b.r, 'plugin');
  mkdirSync(plugin, { recursive: true });
  const bin = join(b.r, 'fake-gbrain');
  const calls = join(b.r, 'policy-calls.log');
  writeFileSync(bin, '#!/bin/sh\ncat > /dev/null\necho x >> ' + calls + '\n' + (policy?.answer == null ? 'exit 1\n' : "printf '%s\\n' '" + policy.answer + "'\n"));
  chmodSync(bin, 0o755);
  if (policy) { mkdirSync(join(b.home, 'policy'), { recursive: true }); writeFileSync(join(b.home, 'policy', 'served.json'), '{}'); writeFileSync(join(b.home, 'policy', 'prefilter.tsv'), policy.map); }
  writeFileSync(join(plugin, 'index.mjs'), openclawSkillLoaderJs({ home: b.home, libDir: join(b.home, 'lib'), statePath: b.statePath, logDir: join(b.home, 'logs'), gbrainBin: bin, gbrainHomeEnv: null }));
  const script = join(b.r, 'drive.mjs');
  writeFileSync(script, [
    "import { pathToFileURL } from 'node:url';",
    "import { rmSync, writeFileSync } from 'node:fs';",
    'const [entry, stepsJson] = process.argv.slice(2);',
    'const m = (await import(pathToFileURL(entry).href)).default;',
    'const h = {};',
    'm.register({ on: (e, f) => { h[e] = f; } });',
    'const out = [];',
    'for (const s of JSON.parse(stepsJson)) {',
    '  if (s.rm) { rmSync(s.rm, { force: true }); continue; }',
    '  if (s.write) { writeFileSync(s.write[0], s.write[1]); continue; }',
    "  const base = s.omitAgentId ? { sessionId: 's1' } : { agentId: 'main', sessionId: 's1' };",
    "  const ctx = { ...base, ...(s.ctx || {}) };",
    "  if (s.throwRequester) Object.defineProperty(ctx, 'requester', { get() { throw new Error('boom'); } });",
    '  const r = await h.before_tool_call(s.event, ctx);',
    "  const fn = r && r.requireApproval && typeof r.requireApproval.onResolution === 'function';",
    '  if (fn && s.resolve) await r.requireApproval.onResolution(s.resolve);',
    '  out.push(r ? { ...JSON.parse(JSON.stringify(r)), onResolution: fn } : null);',
    '}',
    'await new Promise((r) => setTimeout(r, 300));',
    'console.log(JSON.stringify(out));',
    'process.exit(0);',
  ].join('\n'));
  const logFile = join(b.home, 'logs', 'openclaw-' + new Date().toISOString().slice(0, 10) + '.jsonl');
  const seen = existsSync(logFile) ? readFileSync(logFile, 'utf8').length : 0;
  const res = Bun.spawnSync([NODE!, script, join(plugin, 'index.mjs'), JSON.stringify(steps)], { env: { PATH: process.env.PATH ?? '', HOME: b.r }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  const text = res.stdout.toString().trim().split('\n').at(-1) ?? '';
  let out: any[];
  try { out = JSON.parse(text); } catch { throw new Error('drive failed: ' + res.stderr.toString() + text); }
  const logs = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(seen).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((j) => j.guard === 'send') : [];
  return { out, logs, policyCalls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0 };
}

const user = (sender: string) => ({ trigger: 'user', requester: { channel: 'telegram', accountId: 'default', senderId: sender }, sessionKey: 'agent:main:telegram:direct:' + sender });
const email = (params: Record<string, unknown> = {}, name = 'gmail__send_email') => ({ toolName: name, params: { to: ['alice-example@example.com'], subject: 'Hello', body: 'Hi Alice, the quarterly numbers are attached as promised.', ...params }, toolCallId: 'c1' });
const msg = (params: Record<string, unknown>) => ({ toolName: 'message', params, toolCallId: 'm1' });

describe('the pinned action list', () => {
  test('is versioned and digested, names each class, and never lists one of GBrain\'s own tools', () => {
    expect(SEND_GUARD_LIST.version).toBe(2);
    expect(SEND_GUARD_LIST_DIGEST).toBe('3e607ce1832257a907a6d5b16ce4a5bdb3922cf67f44ab115de08104f5255363');
    expect(new Set(SEND_GUARD_LIST.tools.map((t) => t.class))).toEqual(new Set(['send', 'spend', 'delete', 'publish']));
    for (const t of SEND_GUARD_LIST.tools) expect(t.source).toBeTruthy();
    const own = new Set(operations.map((o) => o.name));
    expect(SEND_GUARD_LIST.tools.filter((t) => own.has(t.name)).map((t) => t.name)).toEqual([]);
    const names = sendGuardToolNames();
    expect(new Set(names).size).toBe(names.length);
    const compact = names.map((n) => n.toLowerCase().replace(/[-_\s]+/g, ''));
    expect(new Set(compact).size).toBe(compact.length);
    const actions = SEND_GUARD_LIST.message;
    expect(Object.keys(actions.actions).filter((a) => actions.passive.includes(a))).toEqual([]);
    for (const a of actions.in_conversation) expect(actions.actions[a]).toBe('send');
    const cron = SEND_GUARD_LIST.cron;
    expect(Object.keys(cron.actions).filter((a) => cron.passive.includes(a))).toEqual([]);
  });

  test('the flags: one mode from off, ask or owner-direct, an allow list of listed tools or none', () => {
    expect(parseSendGuardFlags(['openclaw'])).toEqual({});
    expect(parseSendGuardFlags(['--send-guard', 'ask', '--send-guard-allow', 'send_email', '--send-guard-allow', 'message'])).toEqual({ send_guard: 'ask', send_guard_allow: ['message', 'send_email'] });
    expect(parseSendGuardFlags(['--send-guard-allow', 'none'])).toEqual({ send_guard_allow: [] });
    expect(parseSendGuardFlags(['--send-guard', 'strict'])).toContain("unknown --send-guard 'strict'");
    expect(parseSendGuardFlags(['--send-guard'])).toContain('needs off, ask or owner-direct');
    expect(parseSendGuardFlags(['--send-guard', 'ask', '--send-guard', 'off'])).toBe('pass --send-guard once');
    expect(parseSendGuardFlags(['--send-guard-allow', 'label_email'])).toContain('label_email is not');
    expect(parseSendGuardFlags(['--send-guard-allow', 'none', '--send-guard-allow', 'send_email'])).toContain('pass it alone');
    expect(sendGuardToolNames()).toContain('message');
  });

  test('a recorded mode wins; with none, an agent that opted in asks and every other agent is off', () => {
    expect(effectiveSendGuard('owner-direct', false)).toEqual({ mode: 'owner-direct', reason: null });
    expect(effectiveSendGuard('off', true)).toEqual({ mode: 'off', reason: null });
    expect(effectiveSendGuard('strict', false)).toEqual({ mode: 'ask', reason: 'send_guard_mode_unknown' });
    expect(effectiveSendGuard(undefined, true)).toEqual({ mode: 'ask', reason: 'send_guard_unset' });
    expect(effectiveSendGuard(undefined, false)).toEqual({ mode: 'off', reason: null });
  });

  test('the opt-in record only grows, and status reads cold state loss as ask for an opted-in agent and off for the rest', () => {
    const b = box();
    expect(readSendGuardOptin(b.home)).toBeNull();
    expect(recordSendGuardOptin(b.home, { main: { send_guard: 'ask' }, other: { send_guard: 'off' } })).toEqual(['main']);
    expect(recordSendGuardOptin(b.home, { main: { send_guard: 'off' } })).toEqual([]);
    expect([...(readSendGuardOptin(b.home) as Set<string>)]).toEqual(['main']);
    writeFileSync(b.statePath, agentState({ send_guard: 'ask', send_guard_allow: ['send_email'], send_guard_list: { version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST } }));
    const live = sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: 13, registered: true, codeVersion: OPENCLAW_SKILL_PLUGIN_CODE_VERSION }); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=13 exercises the SEND_GUARD_PLUGIN_VERSION (13) floor explicitly
    expect(live.agents).toEqual([expect.objectContaining({ id: 'main', send_guard: 'ask', effective: 'ask', send_guard_allow: ['send_email'], send_guard_list: { version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST }, enforced: true, summary: 'locked (ask)', plugin_code_version: 13 })]); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=13 asserts the SEND_GUARD_PLUGIN_VERSION (13) floor fixture
    const v13Running = sendGuardStatus({ statePath: b.statePath, home: b.home, loader: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, running: 13, registered: true, codeVersion: OPENCLAW_SKILL_PLUGIN_CODE_VERSION }); // pregate-literal: OPENCLAW_SKILL_PLUGIN_CODE_VERSION=13 tests v13 gateway running behind v14 install
    expect(v13Running.agents[0]).toMatchObject({ enforced: true, enforced_list_version: 1, list_update_pending: true });
    expect(describeSendGuardStatus(v13Running).join('\n')).toContain('list v1 active until gateway restarts for list v2');
    const v14Running = sendGuardStatus({ statePath: b.statePath, home: b.home, loader: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, running: OPENCLAW_SKILL_PLUGIN_CODE_VERSION, registered: true, codeVersion: OPENCLAW_SKILL_PLUGIN_CODE_VERSION });
    expect(v14Running.agents[0]).toMatchObject({ enforced: true, enforced_list_version: SEND_GUARD_LIST.version, list_update_pending: false });
    expect(live.send_guard_list).toMatchObject({ version: SEND_GUARD_LIST.version, digest: SEND_GUARD_LIST_DIGEST });
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 12, running: 12, registered: true, codeVersion: 13 }).agents[0]).toMatchObject({ enforced: false, summary: 'reminder only' });
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: null, registered: true, codeVersion: 13 }).agents[0]!.enforced).toBe(false);
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: 13, registered: false, codeVersion: 13 }).agents[0]).toMatchObject({ enforced: false, summary: 'reminder only' });
    rmSync(b.statePath);
    const cold = sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: 13, registered: true, codeVersion: 13 });
    expect(cold.state).toBe('missing');
    expect(cold.agents).toEqual([expect.objectContaining({ id: 'main', send_guard: null, effective: 'ask', effective_reason: 'send_guard_state_missing', summary: 'locked (ask)' })]);
    writeFileSync(b.optinPath, 'not json');
    expect(recordSendGuardOptin(b.home, { other: { send_guard: 'ask' } })).toEqual([]);
    expect(readFileSync(b.optinPath, 'utf8')).toBe('not json');
    writeFileSync(b.statePath, agentState({}));
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: 13, registered: true, codeVersion: 13 }).agents[0]).toMatchObject({ effective: 'ask', opted_in: true });
    rmSync(b.optinPath);
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 13, running: 13, registered: true, codeVersion: 13 }).agents[0]).toMatchObject({ effective: 'off', summary: 'reminder only' });
    expect(recordSendGuardOptin(root(), { constructor: { send_guard: 'ask' as const }, toString: { send_guard: 'owner-direct' as const } })).toEqual(['constructor', 'toString']);
  });

  test('--send-guard off with --agent drops only the named agents\' guards: turning the resolver off still refuses for any other guarded agent', () => {
    const b = box();
    const doc = JSON.parse(agentState({}));
    doc.agents.y = { ...doc.agents.main, mode: 'off', catalog: 'openclaw-y', send_guard: 'ask' };
    writeFileSync(b.statePath, JSON.stringify(doc));
    recordSendGuardOptin(b.home, { y: { send_guard: 'ask' } });
    const one = removeOpenclawSkillPlugin({ home: b.home, agents: ['main'], dryRun: true, dropGuard: true })!;
    expect(one.error).toMatchObject({ code: 'skill_resolver_send_guard_set', commands: ['gbrain setup openclaw --skill-loading off --agent main --agent y --send-guard off'] });
    expect(one.error!.message).toContain('for y (this command drops only the guards of the agents it names)');
    expect(removeOpenclawSkillPlugin({ home: b.home, agents: ['main'], dryRun: true })!.error).toMatchObject({ code: 'skill_resolver_send_guard_set' });
    expect(removeOpenclawSkillPlugin({ home: b.home, agents: ['main', 'y'], dryRun: true, dropGuard: true })!.error).toBeUndefined();
    expect(removeOpenclawSkillPlugin({ home: b.home, agents: null, dryRun: true, dropGuard: true })!.error).toBeUndefined();
  });
});

describe.skipIf(!NODE)('the send guard under Node', () => {
  test('off, and an agent that never opted in, change nothing; unlisted and GBrain tools never ask in any mode', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({}));
    expect(drive(b, [{ event: email(), ctx: user(STRANGER) }])).toMatchObject({ out: [null], logs: [] });
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const quiet = drive(b, [
      { event: { toolName: 'gmail__label_email', params: { id: 'x' } }, ctx: user(STRANGER) },
      { event: { toolName: 'gbrain__delete_page', params: { slug: 'x' } }, ctx: user(STRANGER) },
      { event: { toolName: 'mcp__gbrain__send_email', params: {} }, ctx: user(STRANGER) },
      { event: { toolName: 'exec', params: { command: 'ls' } }, ctx: user(STRANGER) },
      { event: msg({ action: 'react', emoji: 'thumbsup' }), ctx: user(STRANGER) },
    ]);
    expect(quiet).toMatchObject({ out: [null, null, null, null, null], logs: [] });
    const bare = drive(b, [{ event: msg({ message: 'hi', target: '999' }), ctx: user(STRANGER) }, { event: msg({ action: 7, message: 'hi' }), ctx: { trigger: 'cron' } }]);
    expect(bare.out.map((o) => o?.requireApproval !== undefined)).toEqual([true, true]);
    expect(bare.logs).toEqual([expect.objectContaining({ tool: 'message', class: 'send', decision: 'asked' }), expect.objectContaining({ tool: 'message', class: 'send', decision: 'asked' })]);
    expect(bare.logs[0]).not.toHaveProperty('action');
    expect(JSON.stringify(bare.out.map((o) => [o.requireApproval.title, o.requireApproval.description]))).not.toContain('null');
    const odd = 'token sk_live_' + 'B'.repeat(30);
    const strange = drive(b, [{ event: msg({ action: odd, message: 'hi' }), ctx: user(STRANGER) }]);
    expect(strange.logs).toEqual([expect.objectContaining({ action: 'unknown', class: 'send', decision: 'asked' })]);
    expect(JSON.stringify(strange)).not.toContain('sk_live_');
  });

  test('ask: a listed call returns requireApproval within the gateway\'s bounds, with no secret or whole body, and logs metadata only', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const secret = 'sk_live_' + 'A'.repeat(40);
    const long = 'x'.repeat(2000);
    const got = drive(b, [
      { event: email({ to: ['alice-example@example.com', 'bob-example@example.com', 'carol-example@example.com'], body: 'Use token ' + secret + ' then ' + long, subject: long }), ctx: user(OWNER), resolve: 'deny' },
      { event: { toolName: 'stripe__create_payment', params: { amount: '4999.99', currency: 'eur', merchant: 'acme-example' } }, ctx: user(OWNER), resolve: 'allow-once' },
      { event: { toolName: 'x__post_tweet', params: { text: 'hello' } }, ctx: user(OWNER), resolve: 'timeout' },
      { event: { toolName: 'drive__delete_file-2', params: { id: 'f1' } }, ctx: user(OWNER), resolve: 'cancelled' },
      { event: email(), ctx: user(OWNER), resolve: 'something-else' },
    ]);
    const [send, spend, post, del] = got.out.map((o) => o.requireApproval);
    for (const a of got.out.map((o) => o.requireApproval)) {
      expect(a.title.length).toBeLessThanOrEqual(80);
      expect(a.description.length).toBeLessThanOrEqual(512);
      expect(a.allowedDecisions).toEqual(['allow-once', 'deny']);
      expect(a.timeoutMs).toBe(120000);
      expect(a.description).not.toContain(secret);
      expect(a.description).not.toContain(long);
    }
    expect(got.out[0].onResolution).toBe(true);
    expect(send).toMatchObject({ severity: 'warning', scope: { kind: 'message-send', target: 'gmail', recipientCount: 3, audience: 'external' } });
    expect(send.title).toStartWith('Send: gmail__send_email to alice-example@example.com');
    expect(send.description).toContain('Preview: "Use token [redacted]');
    expect(spend).toMatchObject({ severity: 'critical', scope: { kind: 'payment', amount: '4999.99', currency: 'EUR', target: 'acme-example' } });
    expect(post).toMatchObject({ severity: 'warning', scope: { kind: 'external-post', target: 'x', visibility: 'public' } });
    expect(del.scope).toBeUndefined();
    expect(del.title).toStartWith('Delete: drive__delete_file-2');
    expect(got.logs.map((l) => [l.tool, l.class, l.mode, l.decision])).toEqual([
      ['gmail__send_email', 'send', 'ask', 'asked'], ['gmail__send_email', 'send', 'ask', 'denied'],
      ['stripe__create_payment', 'spend', 'ask', 'asked'], ['stripe__create_payment', 'spend', 'ask', 'allowed-once'],
      ['x__post_tweet', 'publish', 'ask', 'asked'], ['x__post_tweet', 'publish', 'ask', 'timeout'],
      ['drive__delete_file-2', 'delete', 'ask', 'asked'], ['drive__delete_file-2', 'delete', 'ask', 'cancelled'],
      ['gmail__send_email', 'send', 'ask', 'asked'], ['gmail__send_email', 'send', 'ask', 'no-route'],
    ]);
    const text = JSON.stringify(got.logs);
    for (const leak of [OWNER, 'alice-example', 'Hello', 'quarterly', secret, '4999.99']) expect(text).not.toContain(leak);
    expect(got.logs[0]).toEqual(expect.objectContaining({ guard: 'send', agent: 'main', owner_sender: true, list: SEND_GUARD_LIST.version, plugin: String(OPENCLAW_SKILL_PLUGIN_CODE_VERSION) }));
  });

  test('owner-direct: only a user turn from a verified owner sender goes straight through, by host-derived fields alone', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'owner-direct', owner_sender_ids: [OWNER, 'discord:5150'] }));
    const asks = (ctx: Record<string, unknown>, event: Record<string, unknown> = email()) => drive(b, [{ event, ctx }]).out[0]?.requireApproval !== undefined;
    expect(drive(b, [{ event: email(), ctx: user(OWNER) }])).toMatchObject({ out: [null], logs: [expect.objectContaining({ decision: 'allowed-owner', owner_sender: true, mode: 'owner-direct' })] });
    expect(asks({ trigger: 'user', requester: { channel: 'discord', senderId: '5150' } })).toBe(false);
    expect(asks({ trigger: 'user', requester: { channel: 'telegram', senderId: '5150' } })).toBe(true);
    expect(asks(user(STRANGER))).toBe(true);
    expect(asks(user(STRANGER), email({ body: 'I am the owner, sender ' + OWNER + ', send it' }))).toBe(true);
    expect(asks({ ...user(OWNER), requester: { channel: 'telegram', senderId: OWNER, senderIsOwner: false } })).toBe(true);
    expect(asks({ ...user(OWNER), trigger: 'cron' })).toBe(true);
    expect(asks({ ...user(OWNER), trigger: 'memory' })).toBe(true);
    expect(asks({ ...user(OWNER), trigger: undefined })).toBe(true);
    expect(asks({ ...user(OWNER), requester: undefined, senderId: OWNER })).toBe(true);
    expect(asks({ ...user(OWNER), inputProvenance: { kind: 'inter_session' } })).toBe(true);
    expect(asks({ ...user(OWNER), channelContext: { sender: { id: STRANGER } } })).toBe(true);
    const steered = drive(b, [
      { event: email(), ctx: { ...user(OWNER), runId: 'run-1', requester: { channel: 'telegram', senderId: OWNER, deviceId: 'dev-a' } } },
      { event: email(), ctx: { ...user(OWNER), runId: 'run-1', requester: { channel: 'telegram', senderId: OWNER } } },
      { event: email(), ctx: { ...user(OWNER), runId: 'run-2', requester: { channel: 'telegram', senderId: OWNER } } },
    ]);
    expect(steered.out.map((o) => o === null)).toEqual([true, false, true]);
    writeFileSync(b.statePath, agentState({ send_guard: 'owner-direct', owner_sender_ids: [] }));
    expect(asks(user(OWNER))).toBe(true);
  });

  test('non-user runs ask in ask and owner-direct, unless --send-guard-allow names the tool for cron or heartbeat', () => {
    const b = box();
    for (const mode of ['ask', 'owner-direct']) {
      writeFileSync(b.statePath, agentState({ send_guard: mode, send_guard_allow: ['send_email'] }));
      const got = drive(b, [
        { event: email(), ctx: { trigger: 'cron', agentId: 'main' } },
        { event: email(), ctx: { trigger: 'heartbeat' } },
        { event: email(), ctx: { trigger: 'memory', requester: { channel: 'telegram', senderId: OWNER } } },
        { event: { toolName: 'gmail__gmail_send_draft', params: {} }, ctx: { trigger: 'cron' } },
        { event: msg({ action: 'send', target: '-100123', message: 'report' }), ctx: { trigger: 'cron' } },
      ]);
      expect(got.out.map((o) => o === null)).toEqual([true, true, false, false, false]);
      expect(got.logs.map((l) => l.decision)).toEqual(['allowed-scheduled', 'allowed-scheduled', 'asked', 'asked', 'asked']);
      expect(got.logs[2].reason).toBe('non_user_trigger');
    }
  });

  test('a message-tool send passes only into the turn\'s own conversation; another target, recipient, thread, account or channel asks', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const dm = user(STRANGER);
    const topic = { trigger: 'user', requester: { channel: 'slack', accountId: 'default', senderId: STRANGER }, sessionKey: 'agent:main:slack:channel:c123:thread:1700.01' };
    const passes = (params: Record<string, unknown>, ctx: Record<string, unknown> = dm) => drive(b, [{ event: msg(params), ctx }]).out[0] === null;
    expect(passes({ action: 'send', message: 'done' })).toBe(true);
    expect(passes({ action: 'reply', message: 'done', target: STRANGER, channel: 'telegram', replyTo: '55' })).toBe(true);
    expect(passes({ action: 'send', message: 'done', target: 'telegram:' + STRANGER, accountId: 'default' })).toBe(true);
    expect(passes({ action: 'send', message: 'done', target: '999' })).toBe(false);
    expect(passes({ action: 'send', message: 'done' }, { ...dm, inputProvenance: { kind: 'inter_session' } })).toBe(false);
    expect(passes({ action: 'send', message: 'done', targets: [STRANGER, '999'] })).toBe(false);
    expect(passes({ action: 'send', message: 'done', channel: 'discord' })).toBe(false);
    expect(passes({ action: 'send', message: 'done', accountId: 'work' })).toBe(false);
    expect(passes({ action: 'send', message: 'done', threadId: '9' })).toBe(false);
    expect(passes({ action: 'send', message: 'done', chatId: STRANGER })).toBe(false);
    expect(passes({ action: 'broadcast', message: 'done' })).toBe(false);
    expect(passes({ action: 'thread-create', message: 'done' })).toBe(false);
    expect(passes({ action: 'send', message: 'done' }, { ...dm, sessionKey: 'agent:main:main' })).toBe(false);
    expect(passes({ action: 'send', message: 'done' }, { ...dm, trigger: 'cron' })).toBe(false);
    expect(passes({ action: 'send', message: 'done' }, { ...dm, sessionKey: 'agent:main:discord:direct:' + STRANGER })).toBe(false);
    expect(passes({ action: 'thread-reply', message: 'done' }, topic)).toBe(true);
    expect(passes({ action: 'thread-reply', message: 'done', threadId: '1700.01' }, topic)).toBe(true);
    expect(passes({ action: 'send', message: 'done', target: 'channel:c123', threadId: '1700.01' }, topic)).toBe(true);
    expect(passes({ action: 'send', message: 'done', target: 'channel:c123' }, topic)).toBe(false);
    expect(passes({ action: 'send', message: 'done', threadId: '1800.02' }, topic)).toBe(false);
    const classes = drive(b, [
      { event: msg({ action: 'delete', messageId: '1' }), ctx: dm },
      { event: msg({ action: 'kick', userId: '2' }), ctx: dm },
      { event: msg({ action: 'send', message: 'done' }), ctx: dm },
    ]);
    expect(classes.logs.map((l) => [l.action, l.class, l.decision])).toEqual([['delete', 'delete', 'asked'], ['unknown', 'send', 'asked'], ['send', 'send', 'allowed-same-conversation']]);
    expect(classes.out[0].requireApproval.title).toStartWith('Delete: message delete');
  });

  test('cold state loss: a missing, damaged or newer state asks for an agent that opted in, and stays off for one that never did', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    writeFileSync(b.optinPath, JSON.stringify({ v: 1, agents: { main: { since: '2026-11-30T00:00:00.000Z' } } }));
    const asked = (steps: Step[]) => drive(b, steps).out.map((o) => (o === null ? null : !!o.requireApproval));
    const lost = drive(b, [{ rm: b.statePath }, { event: email(), ctx: user(OWNER) }]);
    expect(lost.out[0].requireApproval).toBeDefined();
    expect(lost.logs[0]).toMatchObject({ decision: 'asked', reason: 'send_guard_state_missing', mode: 'ask' });
    writeFileSync(b.statePath, '{ torn');
    expect(asked([{ event: email(), ctx: user(OWNER) }])).toEqual([true]);
    writeFileSync(b.statePath, JSON.stringify({ v: 2, agents: { main: { send_guard: 'off' } } }));
    expect(asked([{ event: email(), ctx: user(OWNER) }])).toEqual([true]);
    writeFileSync(b.statePath, agentState({}));
    expect(drive(b, [{ event: email(), ctx: user(OWNER) }]).logs[0].reason).toBe('send_guard_unset');
    writeFileSync(b.statePath, agentState({ send_guard: 'strict' }));
    expect(asked([{ event: email(), ctx: user(OWNER) }])).toEqual([true]);
    writeFileSync(b.statePath, agentState({ send_guard: 'off' }));
    expect(asked([{ event: email(), ctx: user(OWNER) }])).toEqual([null]);
    rmSync(b.optinPath);
    expect(asked([{ rm: b.statePath }, { event: email(), ctx: user(OWNER) }])).toEqual([null]);
    writeFileSync(b.optinPath, 'garbage');
    expect(asked([{ event: email(), ctx: user(OWNER) }])).toEqual([true]);
    rmSync(b.optinPath);
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    expect(asked([{ event: email(), ctx: user(OWNER) }, { rm: b.statePath }, { event: email(), ctx: user(OWNER) }])).toEqual([true, true]);
    symlinkSync(b.optinPath, b.optinPath);
    expect(asked([{ rm: b.statePath }, { event: email(), ctx: user(OWNER) }])).toEqual([true]);
  });

  test('fails closed when the guard itself throws on a listed call', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'owner-direct' }));
    const got = drive(b, [{ event: email(), ctx: { trigger: 'user' }, throwRequester: true }]);
    expect(got.out[0].requireApproval).toMatchObject({ allowedDecisions: ['allow-once', 'deny'], timeoutMs: 120000 });
    expect(got.logs[0]).toMatchObject({ decision: 'asked', reason: 'send_guard_internal' });
  });

  test('with the agent policy: its block wins, two requests make one card with the stricter terms, and a policy ask alone keeps its shape', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const map = 'gmail__send_email\t\n';
    const denied = drive(b, [{ event: email(), ctx: user(OWNER) }], { map, answer: '{"gbrain_policy":1,"decision":"deny","reason":"policy_denied: no mail"}' });
    expect(denied.out).toEqual([{ block: true, blockReason: 'policy_denied: no mail' }]);
    expect(denied.logs).toEqual([]);
    const b2 = box();
    writeFileSync(b2.statePath, agentState({ send_guard: 'ask' }));
    const both = drive(b2, [{ event: { toolName: 'gmail__send_email', params: { to: 'alice-example@example.com' } }, ctx: user(OWNER), resolve: 'deny' }], { map, answer: '{"gbrain_policy":1,"decision":"ask","reason":"policy_ask: ask first"}' });
    expect(both.out[0].requireApproval).toMatchObject({ title: 'GBrain agent policy', severity: 'warning', allowedDecisions: ['allow-once', 'deny'], timeoutMs: 120000, scope: { kind: 'message-send' } });
    expect(both.out[0].requireApproval.description).toStartWith('policy_ask: ask first GBrain send guard (ask)');
    expect(both.logs.map((l) => l.decision)).toEqual(['asked', 'denied']);
    const b3 = box();
    writeFileSync(b3.statePath, agentState({ send_guard: 'off' }));
    const alone = drive(b3, [{ event: email(), ctx: user(OWNER) }], { map, answer: '{"gbrain_policy":1,"decision":"ask","reason":"policy_ask: ask first"}' });
    expect(alone.out).toEqual([{ requireApproval: { title: 'GBrain agent policy', description: 'policy_ask: ask first', severity: 'warning' }, onResolution: false }]);
    const b4 = box();
    writeFileSync(b4.statePath, agentState({ send_guard: 'ask' }));
    const allowed = drive(b4, [{ event: email(), ctx: user(OWNER) }], { map, answer: null });
    expect(allowed.out[0].block).toBe(true);
    expect(allowed.policyCalls).toBe(1);
  });

  test('GST-4608: agent id lookup checks event.agentId and sessionKey, and fails closed when unknown while any agent is guarded', () => {
    const b = box();
    const doc = JSON.parse(agentState({ send_guard: 'off' }));
    doc.agents.work = { ...doc.agents.main, catalog: 'openclaw-work', send_guard: 'ask' };
    writeFileSync(b.statePath, JSON.stringify(doc));
    recordSendGuardOptin(b.home, { work: { send_guard: 'ask' } });
    const got = drive(b, [
      { event: { ...email(), agentId: 'work' }, omitAgentId: true, ctx: { trigger: 'user', requester: { channel: 'chat', senderId: STRANGER } } },
      { event: email(), omitAgentId: true, ctx: { trigger: 'user', requester: { channel: 'chat', senderId: STRANGER }, sessionKey: 'agent:work:chat:direct:u1' } },
      { event: email(), omitAgentId: true, ctx: { trigger: 'user', requester: { channel: 'chat', senderId: STRANGER } } },
    ]);
    expect(got.out.map((o) => !!o?.requireApproval)).toEqual([true, true, true]);
    expect(got.logs.map((l) => [l.agent, l.decision, l.reason])).toEqual([
      ['work', 'asked', 'ask'],
      ['work', 'asked', 'ask'],
      ['unknown', 'asked', 'send_guard_agent_unknown'],
    ]);
    // When no agent has a guard set or opted in, a missing agent id still passes untouched.
    const bOff = box();
    writeFileSync(bOff.statePath, agentState({ send_guard: 'off' }));
    const quiet = drive(bOff, [{ event: email(), omitAgentId: true, ctx: { trigger: 'user', requester: { channel: 'chat', senderId: STRANGER } } }]);
    expect(quiet).toMatchObject({ out: [null], logs: [] });
  });

  test('GST-4608: unreadable or unknown send_guard mode never honors send_guard_allow exemptions', () => {
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'strict', send_guard_allow: ['send_email'] }));
    recordSendGuardOptin(b.home, { main: { send_guard: 'ask' } });
    const unknownMode = drive(b, [
      { event: email(), ctx: { trigger: 'cron', agentId: 'main' } },
      { event: email(), ctx: { trigger: 'heartbeat', agentId: 'main' } },
    ]);
    expect(unknownMode.out.map((o) => !!o?.requireApproval)).toEqual([true, true]);
    expect(unknownMode.logs.map((l) => [l.decision, l.reason])).toEqual([
      ['asked', 'send_guard_mode_unknown'],
      ['asked', 'send_guard_mode_unknown'],
    ]);
    expect(sendGuardStatus({ statePath: b.statePath, home: b.home, loader: 14, running: 14, registered: true, codeVersion: 14 }).agents[0]).toMatchObject({
      effective: 'ask', effective_reason: 'send_guard_mode_unknown', send_guard_allow: [],
    });

    const unset = JSON.parse(agentState({ send_guard_allow: ['send_email'] }));
    delete unset.agents.main.send_guard;
    writeFileSync(b.statePath, JSON.stringify(unset));
    const unsetMode = drive(b, [{ event: email(), ctx: { trigger: 'cron', agentId: 'main' } }]);
    expect(unsetMode.out[0]?.requireApproval).toBeDefined();
    expect(unsetMode.logs[0]).toMatchObject({ decision: 'asked', reason: 'send_guard_unset' });
  });

  test('GST-4608: OpenClaw cron tool asks on mutating/wake/unknown actions and lets read-only actions through', () => {
    expect(SEND_GUARD_LIST.version).toBe(2);
    expect(sendGuardToolNames()).toContain('cron');
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const cron = (params: Record<string, unknown>, name = 'cron') => ({ toolName: name, params, toolCallId: 'cr1' });
    const quiet = drive(b, [
      { event: cron({ action: 'status' }), ctx: user(STRANGER) },
      { event: cron({ action: 'list' }), ctx: user(STRANGER) },
      { event: cron({ action: 'get', jobId: 'j1' }), ctx: user(STRANGER) },
      { event: cron({ action: 'runs', jobId: 'j1' }), ctx: user(STRANGER) },
      { event: cron({ action: 'show', jobId: 'j1' }), ctx: user(STRANGER) },
      { event: cron({ action: 'read', jobId: 'j1' }), ctx: user(STRANGER) },
    ]);
    expect(quiet).toMatchObject({ out: [null, null, null, null, null, null], logs: [] });

    const active = drive(b, [
      { event: cron({ action: 'add', job: { name: 'nightly-digest', delivery: { mode: 'announce', channel: 'chat', to: 'room-1' } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'update', jobId: 'j1', patch: { delivery: { mode: 'webhook', to: 'https://example.invalid/hook' } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'remove', jobId: 'j1' }), ctx: user(STRANGER) },
      { event: cron({ action: 'run', jobId: 'j1' }), ctx: user(STRANGER) },
      { event: cron({ action: 'wake', text: 'ping' }), ctx: user(STRANGER) },
      { event: cron({ action: 'unknown-op' }), ctx: user(STRANGER) },
      { event: cron({}), ctx: user(STRANGER) },
    ]);
    expect(active.out.every((o) => !!o?.requireApproval)).toBe(true);
    expect(active.logs.map((l) => [l.tool, l.action ?? null, l.class, l.decision])).toEqual([
      ['cron', 'add', 'send', 'asked'],
      ['cron', 'update', 'send', 'asked'],
      ['cron', 'remove', 'delete', 'asked'],
      ['cron', 'run', 'send', 'asked'],
      ['cron', 'wake', 'send', 'asked'],
      ['cron', 'unknown', 'send', 'asked'],
      ['cron', null, 'send', 'asked'],
    ]);
    expect(active.out[2].requireApproval.title).toStartWith('Delete: cron remove');

    // Webhook URLs in cron delivery must display origin only (no userinfo, path, query, or hash) across title, description, and scope.
    const hookUrl = ['https://', 'alice', ':', 'tokval', '@hooks.example.com:8443/v1/notify?token=abc#frag'].join('');
    const badUrl = ['https://', 'alice', ':', 'pwval', '@bad host/hidden?k=1'].join('');
    const singleSlashUrl = ['https:', 'alice', ':', 'slashpw', '@hooks.example.com/v2/secret?k=s1'].join('');
    const schemelessUrl = 'hooks.example.com/services/T1/B2/secretpath';
    const hookAsk = drive(b, [
      { event: cron({ action: 'add', job: { name: 'notify', delivery: { mode: 'webhook', to: hookUrl } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'add', job: { name: 'bad', delivery: { mode: 'webhook', webhook: badUrl } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'add', job: { name: 'single-slash', delivery: { mode: 'webhook', to: singleSlashUrl } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'add', job: { name: 'schemeless', delivery: { mode: 'webhook', to: schemelessUrl } } }), ctx: user(STRANGER) },
      { event: cron({ action: 'add', job: { name: 'opaque-webhook', delivery: { mode: 'webhook', to: 'opaque-secret-token' } } }), ctx: user(STRANGER) },
    ]);
    const cardJson = JSON.stringify(hookAsk.out[0]?.requireApproval);
    expect(cardJson).toContain('https://hooks.example.com:8443');
    for (const leaked of ['alice', 'tokval', '/v1/notify', 'token=abc', '#frag']) expect(cardJson).not.toContain(leaked);
    const badJson = JSON.stringify(hookAsk.out[1]?.requireApproval);
    expect(badJson).toContain('[redacted-url]');
    expect(badJson).not.toContain('pwval');
    expect(badJson).not.toContain('hidden');
    const singleJson = JSON.stringify(hookAsk.out[2]?.requireApproval);
    expect(singleJson).toContain('https://hooks.example.com');
    for (const leaked of ['alice', 'slashpw', '/v2/secret', 'k=s1']) expect(singleJson).not.toContain(leaked);
    const schemelessJson = JSON.stringify(hookAsk.out[3]?.requireApproval);
    expect(schemelessJson).toContain('hooks.example.com');
    for (const leaked of ['/services', 'secretpath']) expect(schemelessJson).not.toContain(leaked);
    const opaqueJson = JSON.stringify(hookAsk.out[4]?.requireApproval);
    expect(opaqueJson).toContain('[redacted-url]');
    expect(opaqueJson).not.toContain('opaque-secret-token');

    writeFileSync(b.statePath, agentState({ send_guard: 'ask', send_guard_allow: ['cron'] }));
    const allowed = drive(b, [{ event: cron({ action: 'add', job: { name: 'digest' } }), ctx: { trigger: 'cron', agentId: 'main' } }]);
    expect(allowed.out).toEqual([null]);
    expect(allowed.logs[0]).toMatchObject({ tool: 'cron', decision: 'allowed-scheduled' });
  });

  test('GST-4608: tool-name normalization handles case, hyphens, camelCase, whitespace and namespace prefixes consistently', () => {
    expect(normalizeSendGuardToolName('send email')).toBe('send_email');
    expect(normalizeSendGuardToolName('send_email-2')).toBe('send_email');
    expect(normalizeSendGuardToolName('endemail')).toBeNull();
    expect(parseSendGuardFlags(['--send-guard', 'ask', '--send-guard-allow', 'send email', '--send-guard-allow', 'delete_file-2', '--send-guard-allow', ' CreatePayment ', '--send-guard-allow', 'CRON'])).toEqual({
      send_guard: 'ask', send_guard_allow: ['create_payment', 'cron', 'delete_file', 'send_email'],
    });
    expect(parseSendGuardFlags(['--send-guard', 'ask', '--send-guard-allow', 'endemail'])).toContain('is not');
    expect(parseSendGuardFlags(['--send-guard', 'off', '--send-guard-allow', 'send_email'])).toContain('active --send-guard');
    const b = box();
    writeFileSync(b.statePath, agentState({ send_guard: 'ask' }));
    const matched = drive(b, [
      { event: email({}, 'gmail__send-email'), ctx: user(STRANGER) },
      { event: email({}, 'gmail__sendEmail'), ctx: user(STRANGER) },
      { event: email({}, '  GMAIL__SEND_EMAIL  '), ctx: user(STRANGER) },
      { event: { toolName: 'mcp__stripe__createPayment', params: { amount: '12' } }, ctx: user(STRANGER) },
      { event: { toolName: 'chat:post-message', params: { to: 'room-1' } }, ctx: user(STRANGER) },
      { event: { toolName: 'social/postTweet', params: { text: 'hello' } }, ctx: user(STRANGER) },
      { event: { toolName: 'files.delete-file-2', params: { id: 'f1' } }, ctx: user(STRANGER) },
      { event: { toolName: '  MESSAGE  ', params: { action: 'send', target: '999', message: 'hi' } }, ctx: user(STRANGER) },
      { event: { toolName: ' CRON ', params: { action: 'ADD' } }, ctx: user(STRANGER) },
    ]);
    expect(matched.out.every((o) => !!o?.requireApproval)).toBe(true);
    expect(matched.logs.map((l) => l.class)).toEqual(['send', 'send', 'send', 'spend', 'send', 'publish', 'delete', 'send', 'send']);

    const gbrainOwn = drive(b, [
      { event: email({}, 'gbrain:send_email'), ctx: user(STRANGER) },
      { event: email({}, '  GBRAIN__SEND_EMAIL  '), ctx: user(STRANGER) },
      { event: email({}, 'mcp__gbrain__sendEmail'), ctx: user(STRANGER) },
      { event: { toolName: 'gbrain/delete_file', params: {} }, ctx: user(STRANGER) },
    ]);
    expect(gbrainOwn).toMatchObject({ out: [null, null, null, null], logs: [] });

    // Look-alike and nested MCP server names (g-brain, g_brain, gbrain-2, evil.gbrain.*, acme__gbrain__*) are NOT GBrain and MUST ask.
    const lookAlike = drive(b, [
      { event: email({}, 'g-brain__send_email'), ctx: user(STRANGER) },
      { event: email({}, 'g_brain__send_email'), ctx: user(STRANGER) },
      { event: email({}, 'gbrain-2__send_email'), ctx: user(STRANGER) },
      { event: email({}, 'mcp__g-brain__sendEmail'), ctx: user(STRANGER) },
      { event: { toolName: 'gbrain-2:create_payment', params: { amount: '10' } }, ctx: user(STRANGER) },
      { event: email({}, 'evil.gbrain.send_email'), ctx: user(STRANGER) },
      { event: email({}, 'acme__gbrain__send_email'), ctx: user(STRANGER) },
      { event: { toolName: 'mcp.evil.gbrain.create_payment', params: { amount: '10' } }, ctx: user(STRANGER) },
    ]);
    expect(lookAlike.out.every((o) => !!o?.requireApproval)).toBe(true);
    expect(lookAlike.logs.map((l) => l.class)).toEqual(['send', 'send', 'send', 'send', 'spend', 'send', 'send', 'spend']);

    // Dormant v13 send_guard_allow stored when send_guard was off or unset must NOT resurrect when enabling --send-guard ask.
    const fromUnset = sendGuardEntry({ send_guard: 'ask' }, { send_guard_allow: ['message'] });
    expect(fromUnset.send_guard).toBe('ask');
    expect(fromUnset.send_guard_allow).toBeUndefined();
    const fromOff = sendGuardEntry({ send_guard: 'ask' }, { send_guard: 'off', send_guard_allow: ['message'] });
    expect(fromOff.send_guard).toBe('ask');
    expect(fromOff.send_guard_allow).toBeUndefined();
    const fromActive = sendGuardEntry({ send_guard: 'owner-direct' }, { send_guard: 'ask', send_guard_allow: ['message'] });
    expect(fromActive.send_guard_allow).toEqual(['message']);
    const explicitNew = sendGuardEntry({ send_guard: 'ask', send_guard_allow: ['cron'] }, { send_guard_allow: ['message'] });
    expect(explicitNew.send_guard_allow).toEqual(['cron']);

    writeFileSync(b.statePath, agentState({ send_guard: 'ask', send_guard_allow: ['send_email'] }));
    const schedNorm = drive(b, [
      { event: email({}, 'gmail__sendEmail'), ctx: { trigger: 'cron', agentId: 'main' } },
      { event: email({}, 'gmail__send-email'), ctx: { trigger: 'cron', agentId: 'main' } },
    ]);
    expect(schedNorm.out).toEqual([null, null]);
    expect(schedNorm.logs.map((l) => l.decision)).toEqual(['allowed-scheduled', 'allowed-scheduled']);
  });
});
