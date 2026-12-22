/**
 * What gbrain's policy hook does when gbrain's folder, or part of it, is gone (#13626).
 *
 * 1. Protects: while the owner's policy is enforced, a deleted folder, prefilter, launcher or gbrain binary never lets a
 *    gated call through, whatever /bin/sh is; when it is not enforced, nobody is locked out by the leftover hook; the
 *    hook's command follows every enforcement change on this machine, Codex trust included; a hook without the mark
 *    keeps behaving as it did and is never rewritten.
 * 2. Fails when: a missing file turns an enforced policy off, a policy nobody enforced blocks a call, or a mark change
 *    touches another brain's hook, an unmarked hook or a trust entry the user has not given.
 * 3. Real seams: the command read back from the written settings files, run by real dash and bash; PGLite for setup,
 *    gbrain policy enforce and doctor.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { setEnforcement } from '../src/core/policy/enforcement.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import express from 'express';
import { codexHookTrustHash } from '../src/core/bootstrap/codex-hooks.ts';
import { appendCodexTomlTable, readCodexTomlTable, removeCodexTomlTable } from '../src/core/bootstrap/codex-toml.ts';
import { inspectPolicyHook, markPolicyHooks, syncPolicyHook, type PolicyHookEvent, type PolicyHookHarness, type PolicyHookPaths } from '../src/core/setup/policy-hook.ts';
import { policySetup } from '../src/commands/policy-setup.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { mountAdminPolicy } from '../src/commands/serve-http-access.ts';
import { runPolicyHookDoctor } from '../src/commands/doctor/checks/policy-hook.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { withEnv } from './helpers/with-env.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const root = (name = 'plain') => { const r = join(mkdtempSync(join(tmpdir(), 'gbrain-policy-gone-')), name); mkdirSync(r); roots.push(dirname(r)); return r; };

const HARNESSES = ['claude-code', 'codex'] as const;
const SHELLS = ['dash', 'bash'].flatMap(name => { const path = Bun.which(name); return path ? [[name, path] as const] : []; });
const purge = { tool_name: 'Bash', tool_input: { command: 'gbrain delete people/alice-example --purge' } };
const ls = { tool_name: 'Bash', tool_input: { command: 'ls' } };

interface Install { paths: Required<PolicyHookPaths>; gbrain: string; home: string }
/** A real install under `r`: gbrain's folder holds the policy and the launcher, and the stand-in gbrain denies on stdout. */
function install(r: string, harness: PolicyHookHarness, enforced: boolean): Install {
  const home = join(r, 'gbrain');
  const paths = { claudeSettings: join(r, 'claude', 'settings.json'), codexHooks: join(r, 'codex', 'hooks.json'), codexConfig: join(r, 'codex', 'config.toml'), hookLauncher: join(home, 'hook-launcher', 'gbrain-hook'), policyDir: join(home, 'policy') };
  const gbrain = join(r, 'bin', 'gbrain');
  mkdirSync(dirname(gbrain), { recursive: true });
  writeFileSync(gbrain, '#!/bin/sh\ncat >/dev/null\necho DECIDED\n');
  chmodSync(gbrain, 0o755);
  expect(syncPolicyHook({ harness, enforced, gbrainBin: gbrain, paths, rerun: 'x' }).action).toBe('write');
  writeFileSync(join(paths.policyDir, 'prefilter.tsv'), 'Bash\tgbrain\nmcp__*__buy_*\t\n');
  return { paths, gbrain, home };
}
const settingsOf = (harness: PolicyHookHarness, p: Required<PolicyHookPaths>) => harness === 'codex' ? p.codexHooks : p.claudeSettings;
const commandOf = (harness: PolicyHookHarness, p: Required<PolicyHookPaths>, event: PolicyHookEvent = 'PreToolUse'): string => JSON.parse(readFileSync(settingsOf(harness, p), 'utf8')).hooks[event].at(-1).hooks[0].command;

/** Run a hook command as a machine whose /bin/sh is `shell` does. */
function run(shell: string, command: string, input: unknown = ls): { code: number; out: string; err: string } {
  const r = Bun.spawnSync([shell, '-c', command.replaceAll('/bin/sh', shell)], { stdin: Buffer.from(JSON.stringify(input)), env: { PATH: process.env.PATH ?? '' } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const lines = (s: string) => s.split('\n').filter(Boolean);
/** The command an older gbrain wrote: the same one without the mark and the guard. */
const unmarkedCommand = (command: string) => 'env GBRAIN_HOOK_LANE=policy ' + command.split(' env GBRAIN_HOOK_LANE=policy ')[1]!;

/** Turn an installed hook into the one an older gbrain left, trusted in Codex as that gbrain trusted it. */
function ageHook(harness: PolicyHookHarness, paths: Required<PolicyHookPaths>): void {
  const doc = JSON.parse(readFileSync(settingsOf(harness, paths), 'utf8'));
  for (const [event, state] of [['PreToolUse', 'pre_tool_use'], ['PostToolUse', 'post_tool_use']] as const) {
    const h = doc.hooks[event][0].hooks[0];
    h.command = unmarkedCommand(h.command);
    if (harness !== 'codex') continue;
    const key = ['hooks', 'state', `${paths.codexHooks}:${state}:0:0`];
    removeCodexTomlTable(paths.codexConfig, key);
    appendCodexTomlTable(paths.codexConfig, key, { trusted_hash: codexHookTrustHash(state, h.command, h.timeout) }, 'test');
  }
  writeFileSync(settingsOf(harness, paths), JSON.stringify(doc));
}

test('this machine has both shells the hook has to work in', () => {
  if (process.platform !== 'win32') expect(SHELLS.map(([name]) => name)).toEqual(['dash', 'bash']);
});

for (const [name, shell] of SHELLS) for (const harness of HARNESSES) describe(`${harness} hook under ${name}`, () => {
  test('nothing missing: an ordinary call is silent and a gated one gets gbrain\'s answer, whatever the enforcement', () => {
    for (const enforced of [true, false]) {
      const { paths } = install(root("it's a brain"), harness, enforced);
      const command = commandOf(harness, paths);
      expect(run(shell, command)).toEqual({ code: 0, out: '', err: '' });
      expect(run(shell, command, purge)).toEqual({ code: 0, out: 'DECIDED\n', err: '' });
      expect(run(shell, commandOf(harness, paths, 'PostToolUse'), purge)).toEqual({ code: 0, out: 'DECIDED\n', err: '' });
    }
  });

  test('enforced: a deleted folder, or only a deleted, empty or unusable script, blocks every call with one clear message', () => {
    const { paths, home } = install(root("it's a brain"), harness, true);
    const command = commandOf(harness, paths);
    const script = join(paths.policyDir, 'prefilter.sh');
    const text = readFileSync(script, 'utf8');
    const blocked = () => {
      const r = run(shell, command);
      expect(r).toMatchObject({ code: 2, out: '' });
      expect(lines(r.err)).toHaveLength(1);
      expect(r.err).toStartWith('gbrain policy: blocked.');
      expect(r.err).toContain('the gbrain folder is missing');
      expect(command).not.toContain('not checked');
      expect(r.err).toContain('gbrain policy setup --harness ' + harness);
      expect(r.err).toContain('GBRAIN_HOOK_LANE=policy from ' + settingsOf(harness, paths) + ' by hand');
    };
    rmSync(script);
    blocked();
    writeFileSync(script, '');
    blocked();
    rmSync(script);
    mkdirSync(script);
    blocked();
    rmSync(script, { recursive: true });
    writeFileSync(script, text);
    expect(run(shell, command).code).toBe(0);
    rmSync(home, { recursive: true });
    blocked();
  });

  test('not enforced: a deleted folder or script lets the call through with one line', () => {
    const { paths, home } = install(root("it's a brain"), harness, false);
    const command = commandOf(harness, paths);
    const passes = () => {
      const r = run(shell, command, purge);
      expect(r).toMatchObject({ code: 0, out: '' });
      expect(lines(r.err)).toHaveLength(1);
      expect(r.err).toStartWith('gbrain policy: not checked.');
      expect(r.err).toContain(settingsOf(harness, paths));
    };
    rmSync(join(paths.policyDir, 'prefilter.sh'));
    passes();
    rmSync(home, { recursive: true });
    passes();
  });

  test('the post hook never reports a call that already ran as blocked', () => {
    for (const enforced of [true, false]) {
      const { paths, gbrain, home } = install(root(), harness, enforced);
      const post = commandOf(harness, paths, 'PostToolUse');
      rmSync(gbrain);
      expect(run(shell, post, purge).code).not.toBe(2);
      rmSync(home, { recursive: true });
      expect(run(shell, post, purge)).toEqual({ code: 0, out: '', err: '' });
    }
  });

  test('enforced: a missing launcher or gbrain blocks the gated call only; not enforced it blocks nothing', () => {
    for (const enforced of [true, false]) for (const part of ['launcher', 'gbrain', 'unusable gbrain'] as const) {
      const { paths, gbrain } = install(root(), harness, enforced);
      const command = commandOf(harness, paths);
      if (part === 'launcher') rmSync(dirname(paths.hookLauncher), { recursive: true });
      else if (part === 'gbrain') rmSync(gbrain);
      else chmodSync(gbrain, 0o644);
      const gated = run(shell, command, purge);
      if (enforced) {
        expect(gated).toMatchObject({ code: 2, out: '' });
        expect(gated.err).toContain('gbrain policy: blocked. Your agent policy is enforced, but gbrain could not be started');
        expect(gated.err).toContain('gbrain policy setup --harness ' + harness);
      } else expect(gated.code).not.toBe(2);
      expect(run(shell, command)).toEqual({ code: 0, out: '', err: '' });
    }
  });

  test('enforced: with the published map gone gbrain decides about every call, so the owner\'s own entries still gate', () => {
    const buy = { tool_name: 'mcp__shop__buy_now', tool_input: {} };
    for (const enforced of [true, false]) {
      const { paths } = install(root(), harness, enforced);
      const command = commandOf(harness, paths);
      expect(run(shell, command, buy).out).toBe('DECIDED\n');
      rmSync(join(paths.policyDir, 'prefilter.tsv'));
      expect(run(shell, command, buy)).toEqual({ code: 0, out: enforced ? 'DECIDED\n' : '', err: '' });
      expect(run(shell, command, purge).out).toBe('DECIDED\n');
    }
  });

  test('a hook from an older gbrain, without the mark, does what it did before', () => {
    const { paths, home } = install(root(), harness, true);
    const old = unmarkedCommand(commandOf(harness, paths));
    expect(old).toStartWith(`env GBRAIN_HOOK_LANE=policy /bin/sh ${paths.policyDir}/prefilter.sh `);
    expect(run(shell, old)).toEqual({ code: 0, out: '', err: '' });
    expect(run(shell, old, purge).out).toBe('DECIDED\n');
    rmSync(home, { recursive: true });
    expect(run(shell, old).code).toBe(name === 'dash' ? 2 : 127);
  });
});

describe('markPolicyHooks', () => {
  const trust = (p: Required<PolicyHookPaths>, state: string) => (readCodexTomlTable(p.codexConfig, ['hooks', 'state', `${p.codexHooks}:${state}:0:0`]) as { trusted_hash?: string } | undefined)?.trusted_hash;

  test('changes both hooks to the new enforcement, keeps Codex trusting them, and is a no-op the second time', () => {
    const r = root();
    const { paths } = install(r, 'claude-code', false);
    install(r, 'codex', false);
    const was = trust(paths, 'pre_tool_use');
    expect(markPolicyHooks({ enforced: true, paths }).map(m => m.harness + ':' + m.state)).toEqual(['claude-code:updated', 'codex:updated']);
    for (const h of HARNESSES) {
      expect(inspectPolicyHook(h, paths)).toMatchObject({ state: 'active', mark: 'enforced' });
      for (const event of ['PreToolUse', 'PostToolUse'] as const) expect(commandOf(h, paths, event)).toStartWith('env GBRAIN_POLICY_ENFORCEMENT=enforced ');
      const marked = commandOf(h, paths);
      expect(syncPolicyHook({ harness: h, enforced: true, gbrainBin: join(r, 'bin', 'gbrain'), paths, rerun: 'x' }).action).toBe('keep');
      expect(commandOf(h, paths)).toBe(marked);
    }
    expect(trust(paths, 'pre_tool_use')).not.toBe(was);
    const files = HARNESSES.map(h => readFileSync(settingsOf(h, paths), 'utf8')).concat(readFileSync(paths.codexConfig, 'utf8'));
    expect(markPolicyHooks({ enforced: true, paths }).map(m => m.state)).toEqual(['kept', 'kept']);
    expect(HARNESSES.map(h => readFileSync(settingsOf(h, paths), 'utf8')).concat(readFileSync(paths.codexConfig, 'utf8'))).toEqual(files);
    markPolicyHooks({ enforced: false, paths });
    expect(trust(paths, 'pre_tool_use')).toBe(was);
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'active', mark: 'not_enforced' });
    expect(syncPolicyHook({ harness: 'codex', enforced: false, gbrainBin: join(r, 'bin', 'gbrain'), paths, rerun: 'x' }).action).toBe('keep');
  });

  test('gives Codex no trust the user has not given', () => {
    const { paths } = install(root(), 'codex', false);
    removeCodexTomlTable(paths.codexConfig, ['hooks', 'state', `${paths.codexHooks}:pre_tool_use:0:0`]);
    expect(markPolicyHooks({ enforced: true, paths })[0]!.state).toBe('updated');
    expect(trust(paths, 'pre_tool_use')).toBeUndefined();
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'needs_retrust', mark: 'enforced' });
  });

  test('leaves an unmarked hook, another brain\'s hook, a foreign hook and an unreadable file alone', () => {
    const { paths } = install(root(), 'claude-code', false);
    const file = paths.claudeSettings;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'env GBRAIN_POLICY_ENFORCEMENT=not_enforced /usr/bin/true' }] });
    writeFileSync(file, JSON.stringify(doc));
    expect(markPolicyHooks({ enforced: true, paths: { ...paths, policyDir: join(root(), 'gbrain', 'policy') } })).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(doc));
    expect(markPolicyHooks({ enforced: true, paths })[0]!.state).toBe('updated');
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse[0]).toEqual(doc.hooks.PreToolUse[0]);
    for (const event of ['PreToolUse', 'PostToolUse']) { const e = doc.hooks[event].at(-1).hooks[0]; e.command = unmarkedCommand(e.command); }
    writeFileSync(file, JSON.stringify(doc));
    expect(markPolicyHooks({ enforced: true, paths })[0]).toMatchObject({ state: 'unmarked', detail: expect.stringContaining('gbrain policy setup --harness claude-code') });
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(doc));
    writeFileSync(file, '{ not json');
    expect(markPolicyHooks({ enforced: true, paths })[0]!.state).toBe('failed');
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });
});

describe('setup, enforce and doctor (PGLite)', () => {
  const owner: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (prompt: string) => /Type ([0-9a-f]{8})/.exec(prompt)?.[1] ?? null };
  const declines: TerminalProbe = { ...owner, readAnswer: async () => '' };
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); }, 60_000);
  const doctor = async (paths: PolicyHookPaths) => (await runPolicyHookDoctor({ engine: engine as BrainEngine } as unknown as DoctorContext, Date.now(), paths))[0]!;

  test('setup writes the mark only once the owner confirmed, and updates the other harness too', async () => {
    const r = root();
    const { paths, gbrain, home } = install(r, 'codex', false);
    const setup = (probe: TerminalProbe) => policySetup(engine, { harness: 'claude-code', gbrainBin: gbrain, paths, home, probe });
    const refused = await setup(declines);
    expect(refused.enforcement).toBe('advisory');
    expect(HARNESSES.map(h => inspectPolicyHook(h, paths).mark)).toEqual(['not_enforced', 'not_enforced']);
    const done = await setup(owner);
    expect(done).toMatchObject({ enforcement: 'enforced', protection: 'restart', next: null });
    expect(HARNESSES.map(h => inspectPolicyHook(h, paths))).toMatchObject([{ state: 'active', mark: 'enforced' }, { state: 'active', mark: 'enforced' }]);
    expect((await setup(owner)).protection).toBe('active');
    expect((await doctor(paths)).status).toBe('ok');
  });

  for (const harness of HARNESSES) test(`setup gives an older ${harness} hook the mark, and Codex keeps trusting it`, async () => {
    const { paths, gbrain, home } = install(root(), harness, false);
    await setEnforcement(engine, 'enforced', { probe: owner });
    ageHook(harness, paths);
    expect(inspectPolicyHook(harness, paths)).toMatchObject({ state: 'active', mark: null });
    const warned = await doctor(paths);
    expect(warned).toMatchObject({ status: 'warn', fix: { argv: ['gbrain', 'policy', 'setup', '--harness', harness] } });
    expect(warned.message).toStartWith('policy_hook_outdated:');
    expect(await policySetup(engine, { harness, gbrainBin: gbrain, paths, home, probe: owner })).toMatchObject({ protection: 'restart', next: null });
    expect(inspectPolicyHook(harness, paths)).toMatchObject({ state: 'active', mark: 'enforced' });
    expect(JSON.parse(readFileSync(settingsOf(harness, paths), 'utf8')).hooks.PreToolUse).toHaveLength(1);
  });

  test('neither setup nor an enforcement change turns a hook back on that the user turned off in Codex', async () => {
    const { paths, gbrain, home } = install(root(), 'codex', true);
    await setEnforcement(engine, 'enforced', { probe: owner });
    writeFileSync(paths.codexConfig, readFileSync(paths.codexConfig, 'utf8').replaceAll(/^trusted_hash/gm, 'enabled = false\ntrusted_hash'));
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
    markPolicyHooks({ enforced: false, paths });
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
    expect((await policySetup(engine, { harness: 'codex', gbrainBin: gbrain, paths, home, probe: owner })).protection).toBe('needs_retrust');
    expect(readFileSync(paths.codexConfig, 'utf8').match(/^enabled = false$/gm)).toHaveLength(2);
  });

  test('the owner session\'s enforcement change reaches the hooks too', async () => {
    const r = root();
    await setEnforcement(engine, 'advisory', { probe: owner });
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      syncPolicyHook({ harness: 'claude-code', enforced: false, gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' });
      const app = express();
      mountAdminPolicy(app, (_req, _res, next) => next(), engine);
      const server = app.listen(0, '127.0.0.1');
      await new Promise(done => server.once('listening', done));
      try {
        const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/admin/api/policy/enforce`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"mode":"enforced"}' });
        expect(await res.json()).toMatchObject({ applied: true, mode: 'enforced', hooks: [{ harness: 'claude-code', state: 'updated' }] });
      } finally { server.close(); }
      expect(inspectPolicyHook('claude-code').mark).toBe('enforced');
    });
  });

  test('gbrain policy enforce writes the brain\'s mode into this machine\'s hooks, and doctor names a hook that still says enforced', async () => {
    const r = root();
    await setEnforcement(engine, 'advisory', { probe: owner });
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      const { policyDir } = await import('../src/core/policy/served.ts');
      const { claudeUserSettingsPath } = await import('../src/core/bootstrap/host-specs.ts');
      expect(claudeUserSettingsPath()).toStartWith(r);
      expect(policyDir()).toStartWith(r);
      expect(syncPolicyHook({ harness: 'claude-code', enforced: true, gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' }).action).toBe('write');
      const warned = await doctor({});
      expect(warned).toMatchObject({ status: 'warn', fix: { argv: ['gbrain', 'policy', 'enforce', 'advisory'] } });
      expect(warned.message).toStartWith('policy_hook_outdated:');
      const log = console.log;
      const printed: string[] = [];
      console.log = (s: string) => { printed.push(s); };
      try { await runPolicy(engine, ['enforce', 'advisory']); } finally { console.log = log; }
      expect(printed.join('\n')).toContain('now says not_enforced');
      expect(inspectPolicyHook('claude-code').mark).toBe('not_enforced');
      expect((await doctor({})).status).toBe('ok');
      expect(existsSync(join(policyDir(), 'served.json'))).toBe(true);
    });
  });
});
