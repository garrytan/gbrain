/**
 * The enforcing pre/post tool hooks on each harness (GST-4183 PR 3c-B, plan R2-I): the shell prefilter that keeps an
 * ordinary tool call from starting gbrain, the Claude Code and Codex writers (one PreToolUse and one PostToolUse group,
 * Codex trust that survives a tool-map change), the output each harness reads, and OpenClaw's before_tool_call gate in
 * the generated plugin.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectPolicyHook, POLICY_HOOK_MARKER, prefilterScript, removePolicyHook, syncPolicyHook, type PolicyHookPaths } from '../src/core/setup/policy-hook.ts';
import { readCodexTomlTable, removeCodexTomlTable } from '../src/core/bootstrap/codex-toml.ts';
import { codexHookTrustHash } from '../src/core/bootstrap/codex-hooks.ts';
import { renderHookOutput, timeoutAnswer, toolCallOf } from '../src/core/policy/hook.ts';
import { resolveHookOwnerRoom } from '../src/core/policy/draft-only-narrow.ts';
import { OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION, OPENCLAW_SKILL_PLUGIN_CODE_VERSION, openclawSkillLoaderJs } from '../src/core/setup/openclaw-skill-plugin-code.ts';
import { describeOpenclawSkill, type OpenclawSkillView } from '../src/commands/doctor/checks/skill-resolver-openclaw.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
function root(): string { const r = mkdtempSync(join(tmpdir(), 'gbrain-policy-hook-')); roots.push(r); return r; }

const BIN = '/usr/local/bin/gbrain';
const bash = (command: string) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'tu-1' });

/** Run the prefilter with a stand-in for gbrain that prints RAN and the input it got. map: text, null (no file) or undefined (leave). */
function prefilter(dir: string, input: unknown, map?: string | null): string {
  const script = join(dir, 'prefilter.sh');
  writeFileSync(script, prefilterScript());
  const mapFile = join(dir, 'prefilter.tsv');
  if (map === null) rmSync(mapFile, { force: true });
  else if (map !== undefined) writeFileSync(mapFile, map);
  const r = Bun.spawnSync(['/bin/sh', script, mapFile, '/bin/sh', '-c', 'printf RAN:; cat'], { stdin: Buffer.from(JSON.stringify(input)) });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
}

describe('the shell prefilter', () => {
  test('an ordinary Bash call stays silent while gbrain delete --purge reaches gbrain', () => {
    const d = root();
    expect(prefilter(d, bash('ls -la'), null)).toBe('');
    expect(prefilter(d, bash('git status'), null)).toBe('');
    const purge = bash('gbrain delete people/alice-example --purge');
    expect(prefilter(d, purge, null)).toBe('RAN:' + JSON.stringify(purge));
  });

  test('matches mapped MCP globs, ignores a tool_name inside the tool input, and an empty map runs nothing', () => {
    const d = root();
    const send = { tool_name: 'mcp__mail__send_email', tool_input: { to: 'alice@example.com' } };
    expect(prefilter(d, send, null)).toStartWith('RAN:');
    expect(prefilter(d, { tool_name: 'mcp__mail__list_drafts', tool_input: {} }, null)).toBe('');
    expect(prefilter(d, { tool_name: 'Read', tool_input: { note: '"tool_name":"Bash" gbrain delete x --purge' } }, null)).toBe('');
    expect(prefilter(d, send, '')).toBe('');
  });

  test('the published map replaces the shipped default', () => {
    const d = root();
    expect(prefilter(d, { tool_name: 'mcp__shop__buy_now', tool_input: {} }, 'mcp__*__buy_*\t\n')).toStartWith('RAN:');
    expect(prefilter(d, bash('gbrain delete x --purge'), 'mcp__*__buy_*\t\n')).toBe('');
    expect(prefilter(d, { tool_name: 'exec', tool_input: { command: 'gbrain purge-deleted' } }, 'exec\tgbrain\n')).toStartWith('RAN:');
    expect(prefilter(d, { tool_name: 'exec', tool_input: { command: 'make test' } }, 'exec\tgbrain\n')).toBe('');
  });
});

function paths(r: string): Required<PolicyHookPaths> {
  return { claudeSettings: join(r, 'claude', 'settings.json'), codexHooks: join(r, 'codex', 'hooks.json'), codexConfig: join(r, 'codex', 'config.toml'), hookLauncher: join(r, 'launcher', 'gbrain-hook'), policyDir: join(r, 'gbrain', 'policy') };
}

describe('Claude Code writer', () => {
  test('adds one marked PreToolUse and PostToolUse group beside foreign hooks, keeps on a re-run, removes only its own', () => {
    const r = root();
    const p = paths(r);
    mkdirSync(join(r, 'claude'), { recursive: true });
    const foreign = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/true' }] };
    writeFileSync(p.claudeSettings, JSON.stringify({ model: 'opus', hooks: { PreToolUse: [foreign] } }));
    const first = syncPolicyHook({ harness: 'claude-code', gbrainBin: BIN, paths: p, rerun: 'gbrain policy setup --harness claude-code' });
    expect(first).toMatchObject({ action: 'write', restart: true });
    const doc = JSON.parse(readFileSync(p.claudeSettings, 'utf8'));
    expect(doc.model).toBe('opus');
    expect(doc.hooks.PreToolUse).toHaveLength(2);
    expect(doc.hooks.PreToolUse[0]).toEqual(foreign);
    for (const [event, sub] of [['PreToolUse', 'pre-tool'], ['PostToolUse', 'post-tool']] as const) {
      const g = doc.hooks[event].at(-1);
      expect(g.matcher).toBeUndefined();
      expect(g.hooks[0]._gbrain).toBe(POLICY_HOOK_MARKER);
      expect(g.hooks[0].command).toContain('GBRAIN_HOOK_LANE=policy /bin/sh ' + join(p.policyDir, 'prefilter.sh') + ' ' + join(p.policyDir, 'prefilter.tsv'));
      expect(g.hooks[0].command).toEndWith(BIN + ' hook ' + sub + ' --harness claude-code');
    }
    expect((statSync(join(p.policyDir, 'prefilter.sh')).mode & 0o777).toString(8)).toBe('700');
    expect(inspectPolicyHook('claude-code', p).state).toBe('active');
    expect(syncPolicyHook({ harness: 'claude-code', gbrainBin: BIN, paths: p, rerun: 'x' })).toMatchObject({ action: 'keep', restart: false });
    expect(removePolicyHook({ harness: 'claude-code', paths: p })).toMatchObject({ action: 'remove', restart: true });
    expect(JSON.parse(readFileSync(p.claudeSettings, 'utf8')).hooks).toEqual({ PreToolUse: [foreign] });
    expect(inspectPolicyHook('claude-code', p).state).toBe('missing');
  });

  test('a settings file that does not parse is left untouched and the outcome names the command', () => {
    const r = root();
    const p = paths(r);
    mkdirSync(join(r, 'claude'), { recursive: true });
    writeFileSync(p.claudeSettings, '{ not json');
    expect(syncPolicyHook({ harness: 'claude-code', gbrainBin: BIN, paths: p, rerun: 'gbrain policy setup --harness claude-code' })).toMatchObject({ action: 'print', next: 'gbrain policy setup --harness claude-code' });
    expect(readFileSync(p.claudeSettings, 'utf8')).toBe('{ not json');
    expect(inspectPolicyHook('claude-code', p).state).toBe('unreadable');
    expect(syncPolicyHook({ harness: 'claude-code', gbrainBin: 'gbrain', paths: p, rerun: 'x' }).action).toBe('print');
  });
});

describe('Codex writer', () => {
  test('writes both groups with trust entries; a tool-map change keeps the hook trusted; a dropped trust reads needs_retrust', () => {
    const r = root();
    const p = paths(r);
    expect(syncPolicyHook({ harness: 'codex', gbrainBin: BIN, paths: p, rerun: 'x' })).toMatchObject({ action: 'write', restart: true });
    const hooks = JSON.parse(readFileSync(p.codexHooks, 'utf8')).hooks;
    for (const [event, state] of [['PreToolUse', 'pre_tool_use'], ['PostToolUse', 'post_tool_use']] as const) {
      const h = hooks[event][0].hooks[0];
      expect(h._gbrain).toBeUndefined();
      expect(h.command).toEndWith('--harness codex');
      const t = readCodexTomlTable(p.codexConfig, ['hooks', 'state', p.codexHooks + ':' + state + ':0:0']) as { trusted_hash: string };
      expect(t.trusted_hash).toBe(codexHookTrustHash(state, h.command, 5));
    }
    expect(inspectPolicyHook('codex', p).state).toBe('active');
    writeFileSync(join(p.policyDir, 'prefilter.tsv'), 'mcp__*__buy_*\t\n');
    expect(inspectPolicyHook('codex', p).state).toBe('active');
    expect(syncPolicyHook({ harness: 'codex', gbrainBin: BIN, paths: p, rerun: 'x' }).action).toBe('keep');
    removeCodexTomlTable(p.codexConfig, ['hooks', 'state', p.codexHooks + ':pre_tool_use:0:0']);
    expect(inspectPolicyHook('codex', p)).toMatchObject({ state: 'needs_retrust' });
    expect(syncPolicyHook({ harness: 'codex', gbrainBin: BIN, paths: p, rerun: 'x' }).action).toBe('write');
    expect(inspectPolicyHook('codex', p).state).toBe('active');
    expect(removePolicyHook({ harness: 'codex', paths: p }).action).toBe('remove');
    expect(readCodexTomlTable(p.codexConfig, ['hooks', 'state', p.codexHooks + ':post_tool_use:0:0'])).toBeUndefined();
    expect(inspectPolicyHook('codex', p).state).toBe('missing');
  });
});

describe('hook output per harness', () => {
  const deny = { decision: 'deny' as const, code: 'policy_denied' as const, reason: 'policy_denied: the owner denies purges' };
  const ask = { decision: 'ask' as const, code: 'policy_ask' as const, reason: 'policy_ask: the owner asks first' };
  test('Claude Code gets its permission decision; Codex turns ask into deny; OpenClaw gets the gbrain_policy envelope', () => {
    expect(JSON.parse(renderHookOutput('claude-code', 'pre', ask).stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: ask.reason } });
    expect(JSON.parse(renderHookOutput('claude-code', 'pre', deny).stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    const codex = JSON.parse(renderHookOutput('codex', 'pre', ask).stdout).hookSpecificOutput;
    expect(codex.permissionDecision).toBe('deny');
    expect(codex.permissionDecisionReason).toStartWith('policy_ask:');
    expect(JSON.parse(renderHookOutput('openclaw', 'pre', deny).stdout)).toEqual({ gbrain_policy: 1, decision: 'deny', code: 'policy_denied', reason: deny.reason });
    for (const h of ['claude-code', 'codex'] as const) {
      expect(renderHookOutput(h, 'pre', { decision: 'none' })).toEqual({ stdout: '', exit: 0 });
      expect(renderHookOutput(h, 'post', deny)).toEqual({ stdout: '', exit: 0 });
    }
    const late = timeoutAnswer();
    expect(late).toMatchObject({ decision: 'ask', code: 'policy_hook_timeout' });
    expect(JSON.parse(renderHookOutput('codex', 'pre', late).stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

const NODE = Bun.which('node');

describe.skipIf(!NODE)('OpenClaw before_tool_call', () => {
  /** Load the generated plugin under Node with gbrain replaced by a script that logs its argv and stdin and prints answer. */
  type Runner = 'none' | 'openclaw' | 'broken';
  function drive(r: string, answer: string | null, calls: Array<[string, unknown]>, runner: Runner = 'none', env: Record<string, string> = {}): { out: unknown[]; log: string[]; here: string[]; env: string } {
    const home = join(r, 'gbrain');
    const plugin = join(r, 'plugin');
    mkdirSync(plugin, { recursive: true });
    mkdirSync(join(home, 'logs'), { recursive: true });
    const bin = join(r, 'fake-gbrain');
    const log = join(r, 'calls.log');
    writeFileSync(bin, '#!/bin/sh\necho "$1 $2 $3 $4 $(cat)" >> ' + log + '\nenv > ' + join(r, 'env.txt') + '\n' + (answer === null ? 'exit 1\n' : answer === 'slow' ? 'exec sleep 20\n' : "printf '%s\\n' '" + answer + "'\n"));
    chmodSync(bin, 0o755);
    writeFileSync(join(plugin, 'index.mjs'), openclawSkillLoaderJs({ home, libDir: join(home, 'lib'), statePath: join(home, 'state.json'), logDir: join(home, 'logs'), gbrainBin: bin, gbrainHomeEnv: null }));
    const script = join(r, 'drive.mjs');
    writeFileSync(script, [
      "import { pathToFileURL } from 'node:url';",
      "import { writeFileSync } from 'node:fs';",
      'const [entry, callsJson, runnerUrl, runner] = process.argv.slice(2);',
      'const { runCommandWithTimeout, startedHere } = await import(runnerUrl);',
      'const m = (await import(pathToFileURL(entry).href)).default;',
      'const h = {};',
      "const run = runner === 'openclaw' ? runCommandWithTimeout : async () => { throw new Error('the helper process is gone'); };",
      "m.register({ on: (e, f) => { h[e] = f; }, ...(runner === 'none' ? {} : { runtime: { system: { runCommandWithTimeout: run } } }) });",
      'const out = [];',
      'for (const [kind, event] of JSON.parse(callsJson)) {',
      "  if (kind === 'write') { writeFileSync(event.path, event.text); continue; }",
      "  if (kind === 'before') out.push((await h.before_tool_call(event, { sessionId: 's1', agentId: 'main' })) ?? null);",
      "  else { h.after_tool_call(event, { sessionId: 's1', agentId: 'main' }); await new Promise((r) => setTimeout(r, 400)); out.push('after'); }",
      '}',
      'console.log(JSON.stringify({ out, here: startedHere }));',
      'process.exit(0);',
    ].join('\n'));
    const res = Bun.spawnSync([NODE!, script, join(plugin, 'index.mjs'), JSON.stringify(calls), pathToFileURL(join(import.meta.dir, 'helpers', 'openclaw-command-runner.mjs')).href, runner], { env: { PATH: process.env.PATH ?? '', HOME: r, ...env }, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
    const text = res.stdout.toString().trim().split('\n').at(-1) ?? '';
    let got: { out: unknown[]; here: string[] };
    try { got = JSON.parse(text); } catch { throw new Error('drive failed: ' + res.stderr.toString() + text); }
    return { ...got, log: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [], env: existsSync(join(r, 'env.txt')) ? readFileSync(join(r, 'env.txt'), 'utf8') : '' };
  }
  const exec = (command: string, id = 'call-1') => ({ toolName: 'exec', params: { command }, toolCallId: id });
  const publish = (r: string, map: string) => { mkdirSync(join(r, 'gbrain', 'policy'), { recursive: true }); writeFileSync(join(r, 'gbrain', 'policy', 'served.json'), '{}'); writeFileSync(join(r, 'gbrain', 'policy', 'prefilter.tsv'), map); };

  test.each(['none', 'openclaw', 'broken'] as const)('decides the same through OpenClaw\'s runner, without one and when it fails (%s)', (runner) => {
    const purge = exec('gbrain delete x --purge');
    const answers: Array<[string | null, unknown]> = [
      ['{"gbrain_policy":1,"decision":"deny","reason":"policy_denied: no purges"}', { block: true, blockReason: 'policy_denied: no purges' }],
      ['{"gbrain_policy":1,"decision":"ask","reason":"policy_ask: ask first"}', { requireApproval: { title: 'GBrain agent policy', description: 'policy_ask: ask first', severity: 'warning' } }],
      ['{"gbrain_policy":1,"decision":"none"}', null],
      [null, { block: true, blockReason: expect.stringMatching(/^policy_hook_timeout:/) }],
    ];
    for (const [answer, want] of answers) {
      const r = root();
      publish(r, 'exec\tgbrain\n');
      const got = drive(r, answer, [['before', purge], ['after', purge]], runner, { GBRAIN_DATABASE_URL: 'postgresql://example.invalid/x' });
      expect(got.out).toEqual([want, 'after']);
      expect(got.log.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual(['hook pre-tool', 'hook post-tool']);
      expect(JSON.parse(got.log[0]!.slice('hook pre-tool --harness openclaw '.length))).toMatchObject({ tool_name: 'exec', tool_input: purge.params });
      expect(got.env).toContain('GBRAIN_DATABASE_URL=postgresql://example.invalid/x');
      expect(got.env).toContain('HOME=' + r);
      expect(got.here).toHaveLength(runner === 'openclaw' ? 0 : 2);
    }
  });

  test('a gbrain that is too slow blocks the call through the runner too', () => {
    const r = root();
    publish(r, 'exec\tgbrain\n');
    expect(drive(r, 'slow', [['before', exec('gbrain delete x --purge')]], 'openclaw').out).toEqual([{ block: true, blockReason: expect.stringMatching(/^policy_hook_timeout:/) }]);
  }, 30_000);

  test('a map gbrain rewrites counts from the next tool call', () => {
    const r = root();
    publish(r, '');
    const path = join(r, 'gbrain', 'policy', 'prefilter.tsv');
    const call = ['before', exec('gbrain delete x --purge')] as [string, unknown];
    const got = drive(r, '{"gbrain_policy":1,"decision":"deny","reason":"no"}', [call, ['write', { path, text: 'exec\tgbrain\n' }], call, call, ['write', { path, text: '' }], call]);
    expect(got.out).toEqual([null, { block: true, blockReason: 'no' }, { block: true, blockReason: 'no' }, null]);
  });

  test('nothing published: no tool call starts gbrain', () => {
    const r = root();
    const got = drive(r, '{"gbrain_policy":1,"decision":"deny"}', [['before', exec('gbrain delete x --purge')]]);
    expect(got.out).toEqual([null]);
    expect(got.log).toEqual([]);
  });

  test('deny blocks, ask asks for approval, an unmapped call is silent, and the post hook settles the gated call', () => {
    const r = root();
    publish(r, 'exec\tgbrain\n');
    const denied = drive(r, '{"gbrain_policy":1,"decision":"deny","code":"policy_denied","reason":"policy_denied: no purges"}', [['before', exec('ls')], ['before', exec('gbrain delete x --purge')], ['after', exec('gbrain delete x --purge')]]);
    expect(denied.out).toEqual([null, { block: true, blockReason: 'policy_denied: no purges' }, 'after']);
    expect(denied.log).toHaveLength(2);
    expect(denied.log[0]).toStartWith('hook pre-tool --harness openclaw {');
    expect(JSON.parse(denied.log[0]!.slice('hook pre-tool --harness openclaw '.length))).toMatchObject({ hook_event_name: 'PreToolUse', tool_name: 'exec', tool_input: { command: 'gbrain delete x --purge' }, tool_use_id: 'call-1', session_id: 's1' });
    expect(denied.log[1]).toStartWith('hook post-tool --harness openclaw {');
    const r2 = root();
    publish(r2, 'exec\tgbrain\n');
    const ask = drive(r2, '{"gbrain_policy":1,"decision":"ask","code":"policy_ask","reason":"policy_ask: ask first"}', [['before', exec('gbrain delete y --purge', 'call-2')]]);
    expect(ask.out).toEqual([{ requireApproval: { title: 'GBrain agent policy', description: 'policy_ask: ask first', severity: 'warning' } }]);
  });

  test('a silent-until line keeps the gate quiet until it passes; then the stale copy gates', () => {
    const quiet = root();
    publish(quiet, '#silent-until\t' + (Math.floor(Date.now() / 1000) + 3600) + '\nexec\tgbrain\n');
    expect(drive(quiet, '{"gbrain_policy":1,"decision":"deny"}', [['before', exec('gbrain delete x --purge')]]).log).toEqual([]);
    const stale = root();
    publish(stale, '#silent-until\t' + (Math.floor(Date.now() / 1000) - 60) + '\nexec\tgbrain\n');
    const got = drive(stale, null, [['before', exec('gbrain delete x --purge')]]);
    expect(got.log).toHaveLength(1);
    expect((got.out[0] as { block: boolean }).block).toBe(true);
  });

  test('a dispatched server:tool call is matched and asked about as mcp__server__tool', () => {
    const r = root();
    publish(r, 'mcp__*__send_*\t\n');
    const call = { toolName: 'tool_call', params: { id: 'mail:send_email', args: { to: 'alice@example.com' } }, toolCallId: 'call-9' };
    const got = drive(r, '{"gbrain_policy":1,"decision":"ask","code":"policy_ask","reason":"policy_ask: ask first"}', [['before', call]]);
    expect(got.out).toEqual([{ requireApproval: { title: 'GBrain agent policy', description: 'policy_ask: ask first', severity: 'warning' } }]);
    const asked = JSON.parse(got.log[0]!.slice('hook pre-tool --harness openclaw '.length));
    expect(asked).toMatchObject({ tool_name: 'mcp__mail__send_email', tool_input: { to: 'alice@example.com' } });
    expect(asked.tool_names).toBeUndefined();
    const bare = root();
    publish(bare, 'send_*\t\n');
    expect(drive(bare, '{"gbrain_policy":1,"decision":"deny","reason":"no"}', [['before', call]]).out).toEqual([{ block: true, blockReason: 'no' }]);
  });

  test('gbrain failing on an enforced brain blocks; an empty map (enforcement off) starts nothing', () => {
    const r = root();
    publish(r, 'exec\tgbrain\n');
    const failed = drive(r, null, [['before', exec('gbrain delete x --purge')]]);
    expect((failed.out[0] as { block: boolean; blockReason: string }).block).toBe(true);
    expect((failed.out[0] as { blockReason: string }).blockReason).toStartWith('policy_hook_timeout:');
    const off = root();
    publish(off, '');
    const quiet = drive(off, '{"gbrain_policy":1,"decision":"deny"}', [['before', exec('gbrain delete x --purge')]]);
    expect(quiet.out).toEqual([null]);
    expect(quiet.log).toEqual([]);
  });

  test('policyGuard forwards raw factual host signals to canonical classifySessionOwnerScope fail-closed', () => {
    const resolvePayload = (raw: Record<string, unknown>) => {
      expect(raw.owner_brain_allowed).toBeUndefined();
      const tc = toolCallOf('openclaw', raw);
      expect(tc).not.toBeNull();
      return resolveHookOwnerRoom({
        kind: 'policy_hook',
        protocol: 2,
        secret: '',
        phase: 'pre',
        harness: 'openclaw',
        tool: tc!.tool,
        input: tc!.input,
        ...(tc!.session_scope ? { session_scope: tc!.session_scope } : {}),
      });
    };

    const runPluginScenario = (opts: {
      stateContent?: string | null;
      registerArg: string;
      calls: string[];
      extraEnv?: Record<string, string>;
    }): Array<Record<string, unknown>> => {
      const r = root();
      const home = join(r, 'gbrain');
      const plugin = join(r, 'plugin');
      mkdirSync(plugin, { recursive: true });
      mkdirSync(join(home, 'logs'), { recursive: true });
      publish(r, 'mcp__*__send_*\t\n');
      if (opts.stateContent !== undefined && opts.stateContent !== null) {
        writeFileSync(join(home, 'state.json'), opts.stateContent);
      }
      const bin = join(r, 'fake-gbrain');
      const log = join(r, 'calls.log');
      writeFileSync(bin, '#!/bin/sh\necho "$1 $2 $3 $4 $(cat)" >> ' + log + '\nprintf \'%s\\n\' \'{"gbrain_policy":1,"decision":"none"}\'\n');
      chmodSync(bin, 0o755);
      writeFileSync(join(plugin, 'index.mjs'), openclawSkillLoaderJs({ home, libDir: join(home, 'lib'), statePath: join(home, 'state.json'), logDir: join(home, 'logs'), gbrainBin: bin, gbrainHomeEnv: null }));
      const script = join(r, 'drive-owner.mjs');
      writeFileSync(script, [
        "import { pathToFileURL } from 'node:url';",
        'const [entry] = process.argv.slice(2);',
        'const m = (await import(pathToFileURL(entry).href)).default;',
        'const h = {};',
        'm.register({ ' + opts.registerArg + ', on: (e, f) => { h[e] = f; } });',
        "const call = { toolName: 'mcp__gmail__send_email', params: { to: 'a@example.com' }, toolCallId: 'c1' };",
        ...opts.calls,
        'process.exit(0);',
      ].join('\n'));
      const res = Bun.spawnSync([NODE!, script, join(plugin, 'index.mjs')], {
        env: { PATH: process.env.PATH ?? '', HOME: r, ...(opts.extraEnv ?? {}) },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      expect(res.exitCode).toBe(0);
      return readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line.slice('hook pre-tool --harness openclaw '.length)));
    };

    const defaultState = JSON.stringify({ v: 1, agents: { main: { send_guard: 'off', owner_sender_ids: ['owner-1'] } } });
    const disabledWs = join(root(), 'disabled-ws');
    mkdirSync(disabledWs, { recursive: true });
    writeFileSync(join(disabledWs, '.gbrain-context-disabled'), '1');

    const entries = runPluginScenario({
      stateContent: defaultState,
      registerArg: 'pluginConfig: {}',
      extraEnv: { DISABLED_WS: disabledWs },
      calls: [
        // 0. Non-owner with forged owner-private memoryAudience + senderIsOwner: false -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's1', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' }, requester: { senderId: 'stranger-99', senderIsOwner: false } });",
        // 1. Non-owner requester without explicit senderIsOwner flag -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's2', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' }, requester: { senderId: 'stranger-99' } });",
        // 2. Verified owner requester in owner-direct session -> ALLOWED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's3', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 3. Verified owner requester in shared group room -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's4', sessionKey: 'agent:main:openclaw:group:ops', requester: { senderId: 'owner-1', senderIsOwner: true } });",
        // 4. event.sessionKey fallback when ctx.sessionKey omitted (channel) -> DENIED
        "await h.before_tool_call({ ...call, sessionKey: 'agent:main:openclaw:channel:general' }, { agentId: 'main', trigger: 'user', sessionId: 's5', requester: { senderId: 'owner-1', senderIsOwner: true } });",
        // 5. Verified owner requester with group channelContext.chat.type on main key -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's6', sessionKey: 'agent:main:main', channelContext: { chat: { type: 'group' } }, requester: { senderId: 'owner-1', senderIsOwner: true } });",
        // 6. No ctx.requester + forged memoryAudience='owner-private' + non-owner senderId when owner_sender_ids configured -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's7', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' }, senderId: 'stranger-99' });",
        // 7. Bare sessionKey='main' without agentId + non-owner senderId -> DENIED
        "await h.before_tool_call(call, { trigger: 'user', sessionId: 's8', sessionKey: 'main', memoryAudience: { kind: 'owner-private' }, senderId: 'stranger-99' });",
        // 8-9. Non-owner agentId='helper' on bare 'main' or conflicting 'agent:main:main' -> DENIED
        "await h.before_tool_call(call, { agentId: 'helper', trigger: 'user', sessionId: 's9', sessionKey: 'main', memoryAudience: { kind: 'owner-private' } });",
        "await h.before_tool_call(call, { agentId: 'helper', trigger: 'user', sessionId: 's10', sessionKey: 'agent:main:main', requester: { senderId: 'owner-1', senderIsOwner: true } });",
        // 10. Non-string numeric channelContext.chat.type enum -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's11', sessionKey: 'agent:main:telegram:direct:owner-1', channelContext: { chat: { id: 'g-1', type: 2 } }, requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 11. Workspace with .gbrain-context-disabled sentinel -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's12', sessionKey: 'agent:main:telegram:direct:owner-1', workspaceDir: process.env.DISABLED_WS, requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 12-14. Non-owner memoryAudience ('conversation', 'shared', malformed) with verified ctx.requester -> DENIED
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-conv', sessionKey: 'agent:main:telegram:direct:owner-1', memoryAudience: { kind: 'conversation' }, requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-shared', sessionKey: 'agent:main:telegram:direct:owner-1', memoryAudience: { kind: 'shared' }, requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-bad-aud', sessionKey: 'agent:main:telegram:direct:owner-1', memoryAudience: { kind: 42 }, requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 15. Conflicting ctx.agentId vs event.agentId -> DENIED
        "await h.before_tool_call({ ...call, agentId: 'helper' }, { agentId: 'main', trigger: 'user', sessionId: 's-conflict', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 16. Conflicting ctx.sessionKey (direct) vs event.sessionKey (group) -> DENIED via lineage_keys
        "await h.before_tool_call({ ...call, sessionKey: 'agent:main:openclaw:group:ops' }, { agentId: 'main', trigger: 'user', sessionId: 's-key-split', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 17. Bare direct sessionKey without agentId omits fabricated agent_id='main' and fails closed when any state agent requires owner sender
        "await h.before_tool_call(call, { trigger: 'user', sessionId: 's-no-aid', sessionKey: 'direct:owner-1', memoryAudience: { kind: 'owner-private' } });",
        // 18. All 8 parent lineage fields + conflicting event.sessionKey keeps conflicting event.sessionKey FIRST in 9-slot lineage_keys
        "await h.before_tool_call({ ...call, sessionKey: 'agent:main:openclaw:group:conflict', parentSessionKey: 'p5', parentSession: 'p6', spawnedBy: 'p7', requesterSessionKey: 'p8' }, { agentId: 'main', trigger: 'user', sessionId: 's-lin-9', sessionKey: 'agent:main:telegram:direct:owner-1', parentSessionKey: 'p1', parentSession: 'p2', spawnedBy: 'p3', requesterSessionKey: 'p4', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
        // 19. Verified owner on bare sessionKey='main' (without agentId) reads main's owner_sender_ids -> ALLOWED
        "await h.before_tool_call(call, { trigger: 'user', sessionId: 's-bare-main-owner', sessionKey: 'main', requester: { senderId: 'owner-1', senderIsOwner: true } });",
      ],
    });

    expect(entries).toHaveLength(20);
    expect(entries[2]).toMatchObject({ agent_id: 'main', session_key: 'agent:main:telegram:direct:owner-1', owner_sender_verified: true, owner_sender_required: true, plugin_agent_excluded: false, state_usable: true });
    expect(entries[12]).toMatchObject({ memory_audience: 'conversation', owner_sender_verified: true });
    expect(entries[13]).toMatchObject({ memory_audience: 'shared', owner_sender_verified: true });
    expect(entries[14]).toMatchObject({ memory_audience: '__malformed__' });
    expect(entries[15]).toMatchObject({ agent_conflict: true });
    expect(entries[17]?.agent_id).toBeUndefined();
    expect(entries[17]?.owner_sender_required).toBe(true);
    const lin18 = entries[18]?.lineage_keys as string[] | undefined;
    expect(lin18).toHaveLength(9);
    expect(lin18?.[0]).toBe('agent:main:openclaw:group:conflict');
    expect(entries[19]).toMatchObject({ session_key: 'main', owner_sender_verified: true, owner_sender_required: true, plugin_agent_excluded: false });
    expect(entries[19]?.agent_id).toBeUndefined();

    for (let i = 0; i < entries.length; i++) {
      const room = resolvePayload(entries[i]!);
      if (i === 2 || i === 19) {
        expect(room).toEqual({ room_type: 'owner_direct', remote: false, brain_audience: 'personal' });
      } else {
        expect(room).toBeNull();
      }
    }

    // excludedAgentIds: ['main'] denies bare sessionKey='main' even without explicit agentId
    const excludedBareMain = runPluginScenario({
      stateContent: JSON.stringify({ v: 1, agents: {} }),
      registerArg: "pluginConfig: { excludedAgentIds: ['main'] }",
      calls: [
        "await h.before_tool_call(call, { trigger: 'user', sessionId: 's-excl-main', sessionKey: 'main', memoryAudience: { kind: 'owner-private' } });",
      ],
    });
    expect(excludedBareMain).toHaveLength(1);
    expect(excludedBareMain[0]?.plugin_agent_excluded).toBe(true);
    expect(resolvePayload(excludedBareMain[0]!)).toBeNull();

    // Doctor v19 -> v20 upgrade diagnostic explicitly flags installed v19 loaders
    expect(OPENCLAW_SKILL_PLUGIN_CODE_VERSION).toBeGreaterThanOrEqual(20);
    const v19View: OpenclawSkillView = {
      plugin: 'installed',
      loader_version: OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION,
      running_version: OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION,
      library: 'ok',
      gbrain_version: null,
      gbrain_home: null,
      agents: [{
        id: 'main',
        mode: 'live',
        catalog: 'openclaw-main',
        fresh: true,
        stale_reason: null,
        skills: 5,
        deadline_ms: 150,
        pins: 0,
        conversation_pins: 0,
        suggest_in: ['owner'],
        listing: 'on',
        path_reads: 'none',
        verdict: 'ok',
        host: null,
        owner_unverified: false,
        require_owner_sender: false,
        send_guard: 'off',
        send_guard_allow: [],
      }],
      recent: {
        turns: 0,
        outcomes: {},
        errors: {},
        deadline_misses: 0,
        miss_rate: null,
        latency: null,
        missed_deadlines_ms: [],
        reads: 0,
        reads_of_suggested: 0,
        by_session_class: {},
        by_source: {},
        by_audience: { owner: 0, sender: 0, unknown: 0, other: 0 },
        by_agent_audience: {},
        by_owner_sender: { owner: 0, other: 0, unrecorded: 0 },
        group_owner_turns: 0,
        owner_skills_outside_owner: 0,
        owner_skills_outside_owner_ids: [],
        rebuilds: 0,
        rebuilds_by_cause: {},
        running_version: OPENCLAW_POLICY_SCOPE_PLUGIN_VERSION,
      },
    };
    const v19Diag = describeOpenclawSkill(v19View);
    expect(v19Diag.problem?.code).toBe('skill_resolver_plugin_outdated');
    expect(v19Diag.problem?.what).toContain('policyGuard');
    expect(v19Diag.problem?.what).toContain('draft_only');

    // Explicit empty ownerAgentIds: [] in pluginConfig -> MUST deny 'main' via canonical sessionScopePolicyFromPluginConfig
    const [emptyPluginCfg] = runPluginScenario({
      stateContent: defaultState,
      registerArg: 'pluginConfig: { ownerAgentIds: [] }',
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-empty-1', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
      ],
    });
    expect(emptyPluginCfg).toMatchObject({ agent_id: 'main', plugin_owner_agent_ids: [] });
    expect(resolvePayload(emptyPluginCfg!)).toBeNull();

    // Explicit empty ownerAgentIds: [] in gbrain-context-engine config -> MUST deny 'main'
    const [emptyEngineCfg] = runPluginScenario({
      stateContent: defaultState,
      registerArg: "config: { plugins: { entries: { 'gbrain-context-engine': { config: { ownerAgentIds: [] } } } } }",
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-empty-2', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
      ],
    });
    expect(emptyEngineCfg).toMatchObject({ agent_id: 'main', plugin_owner_agent_ids: [] });
    expect(resolvePayload(emptyEngineCfg!)).toBeNull();

    // excludedAgentIds=['main'] with valid state.json + verified owner -> MUST fail closed
    const [exclEntry] = runPluginScenario({
      stateContent: defaultState,
      registerArg: "pluginConfig: { excludedAgentIds: ['main'] }",
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 'sx', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { senderId: 'owner-1', channel: 'telegram', senderIsOwner: true } });",
      ],
    });
    expect(exclEntry).toMatchObject({ plugin_agent_excluded: true });
    expect(resolvePayload(exclEntry!)).toBeNull();

    // Corrupt/unreadable state.json -> MUST fail closed (state_usable: false)
    const [badEntry] = runPluginScenario({
      stateContent: '{not-valid-json',
      registerArg: "pluginConfig: { excludedAgentIds: ['helper'] }",
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's9', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' }, senderId: 'stranger-99' });",
      ],
    });
    expect(badEntry).toMatchObject({ state_usable: false, session_key: 'agent:main:main' });
    expect(resolvePayload(badEntry!)).toBeNull();

    // Fresh install (missing state.json, no owner_sender_ids) with native host memoryAudience: 'owner-private' + trigger: 'user':
    // 1) without ctx.requester -> ALLOWED
    // 2) with ctx.requester omitting senderIsOwner -> ALLOWED (host-attested owner-private must stay reachable)
    // 3) with explicit ctx.requester.senderIsOwner: false -> DENIED
    // 4) with ctx.requester omitting senderIsOwner and NO memoryAudience -> DENIED
    const freshEntries = runPluginScenario({
      stateContent: null,
      registerArg: 'pluginConfig: {}',
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-fresh-1', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-fresh-2', sessionKey: 'agent:main:telegram:direct:owner-1', memoryAudience: { kind: 'owner-private' }, requester: { channel: 'telegram', senderId: 'owner-1' } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-fresh-3', sessionKey: 'agent:main:telegram:direct:owner-1', memoryAudience: { kind: 'owner-private' }, requester: { channel: 'telegram', senderId: 'stranger-99', senderIsOwner: false } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-fresh-4', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { channel: 'telegram', senderId: 'stranger-99' } });",
      ],
    });
    expect(freshEntries).toHaveLength(4);
    expect(freshEntries[0]).toMatchObject({ state_usable: true, owner_sender_required: false, memory_audience: 'owner-private', trigger: 'user' });
    expect(freshEntries[1]).toMatchObject({ state_usable: true, owner_sender_required: false, memory_audience: 'owner-private', trigger: 'user' });
    expect(freshEntries[1]!.sender_is_owner).toBeUndefined();
    expect(freshEntries[2]).toMatchObject({ sender_is_owner: false });
    expect(resolvePayload(freshEntries[0]!)).toEqual({ room_type: 'owner_direct', remote: false, brain_audience: 'personal' });
    expect(resolvePayload(freshEntries[1]!)).toEqual({ room_type: 'owner_direct', remote: false, brain_audience: 'personal' });
    expect(resolvePayload(freshEntries[2]!)).toBeNull();
    expect(resolvePayload(freshEntries[3]!)).toBeNull();

    // Forward ownerSessionPatterns, strictOwnerScope, and parentSession (including malformed non-string lineage) fail-closed
    const patternEntries = runPluginScenario({
      stateContent: defaultState,
      registerArg: "pluginConfig: {}, config: { plugins: { entries: { 'gbrain-context-engine': { config: { ownerSessionPatterns: ['agent:main:telegram:direct:owner-1'], strictOwnerScope: true } } } } }",
      calls: [
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-pat-1', sessionKey: 'agent:main:main', requester: { channel: 'telegram', senderId: 'owner-1' } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-pat-2', sessionKey: 'agent:main:telegram:direct:owner-1', requester: { channel: 'telegram', senderId: 'owner-1' } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-pat-3', sessionKey: 'agent:main:telegram:direct:owner-1', parentSession: 'agent:main:openclaw:group:ops', requester: { channel: 'telegram', senderId: 'owner-1' } });",
        "await h.before_tool_call(call, { agentId: 'main', trigger: 'user', sessionId: 's-pat-4', sessionKey: 'agent:main:telegram:direct:owner-1', parentSession: 123, requester: { channel: 'telegram', senderId: 'owner-1' } });",
      ],
    });
    expect(patternEntries).toHaveLength(4);
    expect(patternEntries[0]).toMatchObject({ plugin_owner_session_patterns: ['agent:main:telegram:direct:owner-1'], plugin_strict_owner_scope: true });
    expect(resolvePayload(patternEntries[0]!)).toBeNull();
    expect(resolvePayload(patternEntries[1]!)).toEqual({ room_type: 'owner_direct', remote: false, brain_audience: 'personal' });
    expect(patternEntries[2]!.lineage_keys).toContain('agent:main:openclaw:group:ops');
    expect(resolvePayload(patternEntries[2]!)).toBeNull();
    expect(patternEntries[3]!.lineage_keys).toContain('__malformed__');
    expect(resolvePayload(patternEntries[3]!)).toBeNull();

    // Mixed-case agentId ('Main') still resolves lowercase state.json entry ('main') and enforces owner_sender_ids fail-closed
    const [mixedCaseEntry] = runPluginScenario({
      stateContent: defaultState,
      registerArg: 'pluginConfig: {}',
      calls: [
        "await h.before_tool_call(call, { agentId: 'Main', trigger: 'user', sessionId: 's-mixed-1', sessionKey: 'agent:main:main', memoryAudience: { kind: 'owner-private' }, senderId: 'stranger-99' });",
      ],
    });
    expect(mixedCaseEntry).toMatchObject({ owner_sender_required: true, owner_sender_verified: false });
    expect(resolvePayload(mixedCaseEntry!)).toBeNull();
  });
});
