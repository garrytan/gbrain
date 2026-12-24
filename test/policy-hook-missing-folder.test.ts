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
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { enforcementDigest, setEnforcement } from '../src/core/policy/enforcement.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import express from 'express';
import { codexHookTrustHash } from '../src/core/bootstrap/codex-hooks.ts';
import { appendCodexTomlTable, readCodexTomlTable, removeCodexTomlTable } from '../src/core/bootstrap/codex-toml.ts';
import { inspectPolicyHook, markPolicyHooks, policyHookEnforcement, reconcilePolicyHooks, removePolicyHook, syncPolicyHook, type PolicyHookEnforcement, type PolicyHookEvent, type PolicyHookHarness, type PolicyHookPaths } from '../src/core/setup/policy-hook.ts';
import { DEFAULT_TOOL_MAP } from '../src/core/policy/tool-map.ts';
import { writeServedSnapshot } from '../src/core/policy/served.ts';
import { policyHookOnServe } from '../src/core/policy/hook-serve.ts';
import { runPolicyHook } from '../src/commands/hook-policy.ts';
import { policySetup } from '../src/commands/policy-setup.ts';
import { runPolicy } from '../src/commands/policy.ts';
import { mountAdminPolicy } from '../src/commands/serve-http-access.ts';
import { runPolicyHookDoctor } from '../src/commands/doctor/checks/policy-hook.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { CORRECTION_MODE_CONFIG_KEY } from '../src/core/memory-moment/correction-mode.ts';
import { withEnv } from './helpers/with-env.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const root = (name = 'plain') => { const r = join(mkdtempSync(join(tmpdir(), 'gbrain-policy-gone-')), name); mkdirSync(r); roots.push(dirname(r)); return r; };

const HARNESSES = ['claude-code', 'codex'] as const;
const SHELLS = ['dash', 'bash'].flatMap(name => { const path = Bun.which(name); return path ? [[name, path] as const] : []; });
const purge = { tool_name: 'Bash', tool_input: { command: 'gbrain delete people/alice-example --purge' } };
const ls = { tool_name: 'Bash', tool_input: { command: 'ls' } };

const A = 'a'.repeat(16);
const B = 'b'.repeat(16);
/** What brain A, the test's default, says with the owner's proof. */
const says = (enforced: boolean, brain: string | null = A): PolicyHookEnforcement => ({ enforced, proven: true, brain });
interface Install { paths: Required<PolicyHookPaths>; gbrain: string; home: string }
/** A real install under `r`: gbrain's folder holds the policy and the launcher, and the stand-in gbrain denies on stdout. */
function install(r: string, harness: PolicyHookHarness, enforced: boolean): Install {
  const home = join(r, 'gbrain');
  const paths = { claudeSettings: join(r, 'claude', 'settings.json'), codexHooks: join(r, 'codex', 'hooks.json'), codexConfig: join(r, 'codex', 'config.toml'), hookLauncher: join(home, 'hook-launcher', 'gbrain-hook'), policyDir: join(home, 'policy') };
  const gbrain = join(r, 'bin', 'gbrain');
  mkdirSync(dirname(gbrain), { recursive: true });
  writeFileSync(gbrain, '#!/bin/sh\ncat >/dev/null\necho DECIDED\n');
  chmodSync(gbrain, 0o755);
  expect(syncPolicyHook({ harness, enforcement: says(enforced), gbrainBin: gbrain, paths, rerun: 'x' }).action).toBe('write');
  writeFileSync(join(paths.policyDir, 'prefilter.tsv'), `${enforced ? `#enforced-for\t${A}\n` : ''}Bash\tgbrain\nmcp__*__buy_*\t\n`);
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

test('CI has both shells the hook has to work in', () => {
  if (process.env.CI && process.platform === 'linux') expect(SHELLS.map(([name]) => name)).toEqual(['dash', 'bash']);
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

  test('enforced: an unreadable or empty map, or an old one that still says silent, never decides on its own', () => {
    const silent = `#silent-until\t${Math.floor(Date.now() / 1000) + 3600}\nBash\tgbrain\n`;
    for (const enforced of [true, false]) for (const [what, text] of [['silent', silent], ['empty', ''], ['unreadable', null]] as const) {
      const { paths } = install(root(), harness, enforced);
      const map = join(paths.policyDir, 'prefilter.tsv');
      if (text === null) { rmSync(map); mkdirSync(map); if (!enforced) continue; } else writeFileSync(map, text);
      expect([what, run(shell, commandOf(harness, paths), purge).out]).toEqual([what, enforced ? 'DECIDED\n' : '']);
    }
  });

  test('enforced: a map gbrain did not publish for this brain\'s enforced policy never says a call is not covered', () => {
    const buy = { tool_name: 'mcp__shop__buy_now', tool_input: {} };
    const rows = 'Bash\tgbrain\n';
    const silent = `#silent-until\t${Math.floor(Date.now() / 1000) + 3600}\n`;
    const { paths } = install(root(), harness, true);
    for (const [first, asks] of [[silent, true], ['', true], [`#enforced-for\t${B}\n`, true], [`#enforced-for\t${A}\n`, false]] as const) {
      writeFileSync(join(paths.policyDir, 'prefilter.tsv'), first + rows);
      expect([first, run(shell, commandOf(harness, paths), buy)]).toEqual([first, { code: 0, out: asks ? 'DECIDED\n' : '', err: '' }]);
    }
  });

  test('enforced: with the map gone, the post hook still hands gbrain only the calls the shipped map names', () => {
    const { paths } = install(root(), harness, true);
    rmSync(join(paths.policyDir, 'prefilter.tsv'));
    const post = commandOf(harness, paths, 'PostToolUse');
    expect(run(shell, post, { tool_name: 'Write', tool_input: { content: 'private text' } })).toEqual({ code: 0, out: '', err: '' });
    expect(run(shell, post, purge).out).toBe('DECIDED\n');
    writeFileSync(join(paths.policyDir, 'prefilter.tsv'), `#silent-until\t${Math.floor(Date.now() / 1000) + 3600}\nBash\tgbrain\n`);
    expect(run(shell, post).out).toBe('');
    expect(run(shell, post, purge).out).toBe('DECIDED\n');
  });

  test('enforced: a launcher that refuses to start gbrain blocks the gated call; other hooks still read 1', () => {
    for (const enforced of [true, false]) {
      const { paths } = install(root(), harness, enforced);
      writeFileSync(join(dirname(paths.hookLauncher), '.DS_Store'), '');
      const gated = run(shell, commandOf(harness, paths), purge);
      expect(gated).toMatchObject({ code: enforced ? 2 : 1, out: '' });
      expect(gated.err).toContain('refused');
      expect(run(shell, commandOf(harness, paths))).toEqual({ code: 0, out: '', err: '' });
    }
  });

  test('a policy folder nobody can write to blocks nothing', () => {
    const { paths } = install(root(), harness, false);
    mkdirSync(join(paths.policyDir, `seen-${harness}`));
    expect(run(shell, commandOf(harness, paths))).toEqual({ code: 0, out: '', err: '' });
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
    expect(markPolicyHooks({ enforcement: says(true), paths }).map(m => m.harness + ':' + m.state)).toEqual(['claude-code:updated', 'codex:updated']);
    for (const h of HARNESSES) {
      expect(inspectPolicyHook(h, paths)).toMatchObject({ state: 'active', mark: 'enforced' });
      for (const event of ['PreToolUse', 'PostToolUse'] as const) expect(commandOf(h, paths, event)).toStartWith('env GBRAIN_POLICY_ENFORCEMENT=enforced ');
      const marked = commandOf(h, paths);
      expect(syncPolicyHook({ harness: h, enforcement: says(true), gbrainBin: join(r, 'bin', 'gbrain'), paths, rerun: 'x' }).action).toBe('keep');
      expect(commandOf(h, paths)).toBe(marked);
    }
    expect(trust(paths, 'pre_tool_use')).not.toBe(was);
    const files = HARNESSES.map(h => readFileSync(settingsOf(h, paths), 'utf8')).concat(readFileSync(paths.codexConfig, 'utf8'));
    expect(markPolicyHooks({ enforcement: says(true), paths }).map(m => m.state)).toEqual(['kept', 'kept']);
    expect(HARNESSES.map(h => readFileSync(settingsOf(h, paths), 'utf8')).concat(readFileSync(paths.codexConfig, 'utf8'))).toEqual(files);
    markPolicyHooks({ enforcement: says(false), paths });
    expect(trust(paths, 'pre_tool_use')).toBe(was);
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'active', mark: 'not_enforced' });
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(false), gbrainBin: join(r, 'bin', 'gbrain'), paths, rerun: 'x' }).action).toBe('keep');
  });

  test('only the brain the hook names, with the owner\'s proof, or the owner\'s code takes an enforced mark back', () => {
    const { paths, gbrain } = install(root(), 'claude-code', true);
    const other = says(false, B);
    const lower = (enforcement: PolicyHookEnforcement, confirmed = false) => markPolicyHooks({ enforcement, confirmed, paths })[0]!;
    for (const enforcement of [other, says(false, null), { ...says(false), proven: false }, { ...says(true), proven: false }]) {
      expect(lower(enforcement).state).toBe(enforcement.enforced ? 'kept' : 'held');
      const before = readFileSync(paths.claudeSettings, 'utf8');
      expect(syncPolicyHook({ harness: 'claude-code', enforcement, gbrainBin: gbrain, paths, rerun: 'x' }).action).toBe(enforcement.brain === A ? 'keep' : 'print');
      expect(readFileSync(paths.claudeSettings, 'utf8')).toBe(before);
      expect(inspectPolicyHook('claude-code', paths).mark).toBe('enforced');
    }
    expect(lower(other).detail).toContain('by hand');
    expect(lower(says(false)).state).toBe('updated');
    expect(inspectPolicyHook('claude-code', paths).mark).toBe('not_enforced');
    lower(says(true));
    expect(lower(other, true).state).toBe('updated');
    expect(inspectPolicyHook('claude-code', paths)).toMatchObject({ mark: 'not_enforced', brain: B });
  });

  test('an enforced hook among several keeps its mark, whichever comes first, and another brain does not collapse them', () => {
    for (const oldFirst of [true, false]) {
      const { paths, gbrain } = install(root(), 'claude-code', true);
      const doc = JSON.parse(readFileSync(paths.claudeSettings, 'utf8'));
      const marked = doc.hooks.PreToolUse[0];
      const old = { hooks: [{ ...marked.hooks[0], command: unmarkedCommand(marked.hooks[0].command) }] };
      doc.hooks.PreToolUse = oldFirst ? [old, marked] : [marked, old];
      const text = JSON.stringify(doc);
      writeFileSync(paths.claudeSettings, text);
      const sync = (enforcement: PolicyHookEnforcement) => syncPolicyHook({ harness: 'claude-code', enforcement, gbrainBin: gbrain, paths, rerun: 'x' });
      expect(sync({ enforced: false, proven: false, brain: B })).toMatchObject({ action: 'print', detail: expect.stringContaining('another brain') });
      expect(readFileSync(paths.claudeSettings, 'utf8')).toBe(text);
      expect(sync({ ...says(false), proven: false }).action).toBe('write');
      expect(JSON.parse(readFileSync(paths.claudeSettings, 'utf8')).hooks.PreToolUse).toHaveLength(1);
      expect(inspectPolicyHook('claude-code', paths)).toMatchObject({ mark: 'enforced', brain: A });
    }
  });

  test('an enforced record gbrain cannot verify does not mark a hook that was not enforced', () => {
    const { paths, gbrain } = install(root(), 'claude-code', false);
    const unverified = { ...says(true), proven: false };
    markPolicyHooks({ enforcement: unverified, paths });
    syncPolicyHook({ harness: 'claude-code', enforcement: unverified, gbrainBin: gbrain, paths, rerun: 'x' });
    expect(inspectPolicyHook('claude-code', paths).mark).toBe('not_enforced');
  });

  test('two enforcement changes that finish in the wrong order leave the hook with what the brain says', async () => {
    const { paths } = install(root(), 'claude-code', false);
    const record = (mode: 'advisory' | 'enforced') => JSON.stringify({ mode, proof: { method: 'terminal', digest: enforcementDigest(mode), at: new Date().toISOString() } });
    let stored = record('advisory');
    let reads = 0;
    const engine = { getConfig: async () => { const seen = stored; if (++reads === 1) stored = record('enforced'); return seen; }, readPersistenceBrainId: async () => '00000000-0000-4000-8000-000000000000' };
    expect((await reconcilePolicyHooks(engine as never, { confirmed: true, paths }))[0]!.state).toBe('updated');
    expect(inspectPolicyHook('claude-code', paths).mark).toBe('enforced');
  });

  test('Codex trust written as an inline table or with the user\'s own keys moves in place, and nothing else changes', () => {
    const { paths } = install(root(), 'codex', false);
    const hash = (state: string) => trust(paths, state)!;
    const key = (state: string) => `"${paths.codexHooks}:${state}:0:0"`;
    writeFileSync(paths.codexConfig, `model = "x"\n\n[hooks.state]\n# mine\n${key('pre_tool_use')} = { enabled = true, trusted_hash = "${hash('pre_tool_use')}" }\n${key('post_tool_use')} = { trusted_hash = "${hash('post_tool_use')}" }\n`);
    const before = readFileSync(paths.codexConfig, 'utf8');
    const old = [hash('pre_tool_use'), hash('post_tool_use')];
    for (let i = 0; i < 3; i++) {
      markPolicyHooks({ enforcement: says(true), paths });
      expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'active', mark: 'enforced' });
      expect(readFileSync(paths.codexConfig, 'utf8')).toBe(before.replace(old[0]!, hash('pre_tool_use')).replace(old[1]!, hash('post_tool_use')));
      markPolicyHooks({ enforcement: says(false), paths });
      expect(readFileSync(paths.codexConfig, 'utf8')).toBe(before);
    }
  });

  test('when Codex\'s trust cannot be written the hook keeps the command Codex trusts, and a half-finished change is repaired', () => {
    const { paths } = install(root(), 'codex', false);
    const hooks = readFileSync(paths.codexHooks, 'utf8');
    const config = readFileSync(paths.codexConfig, 'utf8');
    writeFileSync(paths.codexConfig, `${config}\n# ${trust(paths, 'pre_tool_use')}\n`);
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('failed');
    expect(readFileSync(paths.codexHooks, 'utf8')).toBe(hooks);
    expect(inspectPolicyHook('codex', paths).state).toBe('active');
    writeFileSync(paths.codexConfig, config);
    markPolicyHooks({ enforcement: says(true), paths });
    writeFileSync(paths.codexConfig, config);
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('updated');
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'active', mark: 'enforced' });
  });

  test.skipIf(process.getuid?.() === 0)('when writing Codex\'s trust fails, the hook file goes back too', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    const elsewhere = join(root(), 'locked');
    mkdirSync(elsewhere);
    const locked = { ...paths, codexConfig: join(elsewhere, 'config.toml') };
    writeFileSync(locked.codexConfig, readFileSync(paths.codexConfig, 'utf8'));
    const hooks = readFileSync(paths.codexHooks, 'utf8');
    chmodSync(elsewhere, 0o555);
    try {
      expect(markPolicyHooks({ enforcement: says(true), paths: locked })[0]!.state).toBe('failed');
      expect(syncPolicyHook({ harness: 'codex', enforcement: says(true), gbrainBin: gbrain, paths: locked, rerun: 'x' }).action).toBe('print');
    } finally { chmodSync(elsewhere, 0o755); }
    expect(readFileSync(paths.codexHooks, 'utf8')).toBe(hooks);
    expect(inspectPolicyHook('codex', locked)).toMatchObject({ state: 'active', mark: 'not_enforced' });
  });

  test('a config that does not parse is named, never quoted', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    writeFileSync(paths.codexConfig, '[model_providers.x]\nexperimental_bearer_token = SYNTHETIC_VALUE\n');
    const said = [...markPolicyHooks({ enforcement: says(true), paths }), syncPolicyHook({ harness: 'codex', enforcement: says(true), gbrainBin: gbrain, paths, rerun: 'x' }), inspectPolicyHook('codex', paths)];
    expect(said).toHaveLength(3);
    for (const s of said) { expect(s.detail).toContain(paths.codexConfig); expect(JSON.stringify(s)).not.toContain('SYNTHETIC'); }
  });

  test('another hook in gbrain\'s group survives a mark change, setup and removal, and each keeps its own trust', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    const doc = JSON.parse(readFileSync(paths.codexHooks, 'utf8'));
    const mine = { type: 'command', command: '/usr/bin/true', timeout: 9 };
    doc.hooks.PreToolUse[0].hooks.unshift(mine);
    writeFileSync(paths.codexHooks, JSON.stringify(doc));
    const key = (i: number) => ['hooks', 'state', `${paths.codexHooks}:pre_tool_use:0:${i}`];
    const ours = trust(paths, 'pre_tool_use')!;
    removeCodexTomlTable(paths.codexConfig, key(0));
    appendCodexTomlTable(paths.codexConfig, key(0), { trusted_hash: 'sha256:mine' }, 'mine');
    appendCodexTomlTable(paths.codexConfig, key(1), { trusted_hash: ours }, 'ours');
    expect(inspectPolicyHook('codex', paths).state).toBe('active');
    const stays = () => {
      expect(JSON.parse(readFileSync(paths.codexHooks, 'utf8')).hooks.PreToolUse[0].hooks[0]).toEqual(mine);
      expect((readCodexTomlTable(paths.codexConfig, key(0)) as { trusted_hash: string }).trusted_hash).toBe('sha256:mine');
    };
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('updated');
    stays();
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'active', mark: 'enforced' });
    writeFileSync(join(paths.policyDir, 'prefilter.sh'), 'old');
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(true), gbrainBin: gbrain, paths, rerun: 'x' }).action).toBe('write');
    stays();
    expect(inspectPolicyHook('codex', paths).state).toBe('active');
    const narrowed = JSON.parse(readFileSync(paths.codexHooks, 'utf8'));
    narrowed.hooks.PreToolUse[0].matcher = 'Bash';
    writeFileSync(paths.codexHooks, JSON.stringify(narrowed));
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(true), gbrainBin: gbrain, paths, rerun: 'x' })).toMatchObject({ action: 'print', detail: expect.stringContaining('a group of its own') });
    expect(JSON.parse(readFileSync(paths.codexHooks, 'utf8'))).toEqual(narrowed);
    expect(removePolicyHook({ harness: 'codex', paths }).action).toBe('remove');
    stays();
    expect(inspectPolicyHook('codex', paths).state).toBe('missing');
  });

  test('a hook in a group for some tools only is never called active, and its command is left alone', () => {
    for (const harness of HARNESSES) {
      const { paths } = install(root(), harness, false);
      const doc = JSON.parse(readFileSync(settingsOf(harness, paths), 'utf8'));
      doc.hooks.PreToolUse[0].matcher = 'Bash';
      const text = JSON.stringify(doc);
      writeFileSync(settingsOf(harness, paths), text);
      expect(inspectPolicyHook(harness, paths)).toMatchObject({ state: 'partial', detail: expect.stringContaining('only some tools') });
      expect(markPolicyHooks({ enforcement: says(true), paths })[0]).toMatchObject({ state: 'failed', detail: expect.stringContaining('only some tools') });
      expect(readFileSync(settingsOf(harness, paths), 'utf8')).toBe(text);
    }
  });

  test('a change to another brain that stopped before Codex\'s trust is reported, never called done', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    const config = readFileSync(paths.codexConfig, 'utf8');
    expect(markPolicyHooks({ enforcement: says(true, B), paths })[0]!.state).toBe('updated');
    writeFileSync(paths.codexConfig, config);
    expect(markPolicyHooks({ enforcement: says(true, B), paths })[0]).toMatchObject({ state: 'needs_retrust', detail: expect.stringContaining('/hooks') });
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(true, B), gbrainBin: gbrain, paths, rerun: 'x' })).toMatchObject({ action: 'print', detail: expect.stringContaining('/hooks') });
    expect(readFileSync(paths.codexConfig, 'utf8')).toBe(config);
  });

  test('a hook the user turned off in Codex stays off when it moved and the folder now holds another brain', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    writeFileSync(paths.codexConfig, readFileSync(paths.codexConfig, 'utf8').replace(/^trusted_hash/m, 'enabled = false\ntrusted_hash'));
    const doc = JSON.parse(readFileSync(paths.codexHooks, 'utf8'));
    doc.hooks.PreToolUse.unshift({ hooks: [{ type: 'command', command: '/usr/bin/true' }] });
    writeFileSync(paths.codexHooks, JSON.stringify(doc));
    const pre = () => [JSON.parse(readFileSync(paths.codexHooks, 'utf8')).hooks.PreToolUse, readCodexTomlTable(paths.codexConfig, ['hooks', 'state', `${paths.codexHooks}:pre_tool_use:0:0`])];
    const before = pre();
    expect(before[1]).toMatchObject({ enabled: false });
    expect(markPolicyHooks({ enforcement: says(true, B), paths })[0]).toMatchObject({ state: 'needs_retrust', detail: expect.stringContaining('turned off there') });
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(true, B), gbrainBin: gbrain, paths, rerun: 'x' })).toMatchObject({ action: 'print', detail: expect.stringContaining('turned off in Codex') });
    expect(pre()).toEqual(before);
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
  });

  test('with only the post hook turned off in Codex, the pre hook still follows enforcement both ways', () => {
    for (const enforced of [true, false]) {
      const { paths, home } = install(root(), 'codex', !enforced);
      const at = readFileSync(paths.codexConfig, 'utf8');
      const i = at.indexOf('trusted_hash', at.indexOf(':post_tool_use:'));
      writeFileSync(paths.codexConfig, `${at.slice(0, i)}enabled = false\n${at.slice(i)}`);
      const post = commandOf('codex', paths, 'PostToolUse');
      expect(markPolicyHooks({ enforcement: says(enforced), paths })[0]).toMatchObject({ state: 'needs_retrust', detail: expect.stringContaining('PostToolUse') });
      expect(inspectPolicyHook('codex', paths).mark).toBe(enforced ? 'enforced' : 'not_enforced');
      expect(trust(paths, 'pre_tool_use')).toBe(codexHookTrustHash('pre_tool_use', commandOf('codex', paths), 5));
      expect(commandOf('codex', paths, 'PostToolUse')).toBe(post);
      expect(readFileSync(paths.codexConfig, 'utf8')).toContain('enabled = false');
      rmSync(home, { recursive: true });
      for (const [, shell] of SHELLS) expect(run(shell, commandOf('codex', paths)).code).toBe(enforced ? 2 : 0);
    }
  });

  test('when gbrain\'s hook has moved, its Codex trust entry moves with the user\'s keys and comments', () => {
    const { paths, gbrain } = install(root(), 'codex', false);
    writeFileSync(paths.codexConfig, readFileSync(paths.codexConfig, 'utf8').replace(/^trusted_hash/m, '# mine\nenabled = true\ntrusted_hash'));
    const before = readFileSync(paths.codexConfig, 'utf8');
    const doc = JSON.parse(readFileSync(paths.codexHooks, 'utf8'));
    doc.hooks.PreToolUse.unshift({ hooks: [{ type: 'command', command: '/usr/bin/true' }] });
    writeFileSync(paths.codexHooks, JSON.stringify(doc));
    expect(syncPolicyHook({ harness: 'codex', enforcement: says(false), gbrainBin: gbrain, paths, rerun: 'x' }).action).toBe('write');
    expect(inspectPolicyHook('codex', paths).state).toBe('active');
    expect(readFileSync(paths.codexConfig, 'utf8')).toBe(before.replace(':pre_tool_use:0:0', ':pre_tool_use:1:0'));
  });

  test('one old entry does not keep the marked one from changing', () => {
    const { paths } = install(root(), 'claude-code', true);
    const doc = JSON.parse(readFileSync(paths.claudeSettings, 'utf8'));
    const post = doc.hooks.PostToolUse[0].hooks[0];
    post.command = unmarkedCommand(post.command);
    writeFileSync(paths.claudeSettings, JSON.stringify(doc));
    expect(markPolicyHooks({ enforcement: says(false), paths })[0]!.state).toBe('unmarked');
    expect(inspectPolicyHook('claude-code', paths).mark).toBe('not_enforced');
    expect(commandOf('claude-code', paths, 'PostToolUse')).toBe(post.command);
  });

  test('setup repairs a missing launcher, and keeps a Codex hook off that the user turned off before it moved', () => {
    const { paths, gbrain } = install(root(), 'codex', true);
    const sync = () => syncPolicyHook({ harness: 'codex', enforcement: says(true), gbrainBin: gbrain, paths, rerun: 'x' });
    rmSync(paths.hookLauncher);
    expect(sync().action).toBe('write');
    expect(existsSync(paths.hookLauncher)).toBe(true);
    expect(sync().action).toBe('keep');
    writeFileSync(paths.codexConfig, readFileSync(paths.codexConfig, 'utf8').replace(/^trusted_hash/m, 'enabled = false\ntrusted_hash'));
    const doc = JSON.parse(readFileSync(paths.codexHooks, 'utf8'));
    doc.hooks.PreToolUse.unshift({ hooks: [{ type: 'command', command: '/usr/bin/true' }] });
    writeFileSync(paths.codexHooks, JSON.stringify(doc));
    expect(sync()).toMatchObject({ action: 'print', detail: expect.stringContaining('turned off in Codex') });
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
    expect(readFileSync(paths.codexConfig, 'utf8')).toContain('enabled = false');
  });

  test('gives Codex no trust the user has not given', () => {
    const { paths } = install(root(), 'codex', false);
    removeCodexTomlTable(paths.codexConfig, ['hooks', 'state', `${paths.codexHooks}:pre_tool_use:0:0`]);
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('needs_retrust');
    expect(trust(paths, 'pre_tool_use')).toBeUndefined();
    expect(inspectPolicyHook('codex', paths)).toMatchObject({ state: 'needs_retrust', mark: 'enforced' });
  });

  test('leaves an unmarked hook, another brain\'s hook, a foreign hook and an unreadable file alone', () => {
    const { paths } = install(root(), 'claude-code', false);
    const file = paths.claudeSettings;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.hooks.PreToolUse.unshift({ matcher: 'Bash', hooks: [{ type: 'command', command: 'env GBRAIN_POLICY_ENFORCEMENT=not_enforced /usr/bin/true' }] });
    writeFileSync(file, JSON.stringify(doc));
    expect(markPolicyHooks({ enforcement: says(true), paths: { ...paths, policyDir: join(root(), 'gbrain', 'policy') } })).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(doc));
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('updated');
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.PreToolUse[0]).toEqual(doc.hooks.PreToolUse[0]);
    for (const event of ['PreToolUse', 'PostToolUse']) { const e = doc.hooks[event].at(-1).hooks[0]; e.command = unmarkedCommand(e.command); }
    writeFileSync(file, JSON.stringify(doc));
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]).toMatchObject({ state: 'unmarked', detail: expect.stringContaining('gbrain policy setup --harness claude-code') });
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(doc));
    writeFileSync(file, '{ not json');
    expect(markPolicyHooks({ enforcement: says(true), paths })[0]!.state).toBe('failed');
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });
});

describe('gbrain\'s own answer when the hook says enforced and serve is not running', () => {
  const answer = async (home: string, input: unknown, enforcedFor: string | null) => {
    let out = '';
    await runPolicyHook('pre-tool', ['--harness', 'codex'], { stdin: JSON.stringify(input), home, configOverride: null, enforcedFor, disableTelemetry: true, write: s => { out += s; } });
    return out ? JSON.parse(out).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string } : null;
  };
  const buy = { tool_name: 'mcp__shop__buy_now', tool_input: {} };

  test('no served policy: a call only the owner\'s own map names is held, not let through', async () => {
    const home = root();
    expect(await answer(home, buy, null)).toBeNull();
    expect(await answer(home, buy, A)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/^policy_served_missing: this hook says your agent policy is enforced/) });
  });

  test('a gbrain serve from before the brain check cannot say that nothing covers the call', async () => {
    const home = root();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const cfg = { engine: 'pglite', database_path: join(home, 'brain.pglite') } as never;
      const { ensureIpcSecretForConfig, resolveSocketPathForConfig } = await import('../src/core/context/resolve-ipc.ts');
      ensureIpcSecretForConfig(cfg);
      const path = resolveSocketPathForConfig(cfg)!;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      let reply: Record<string, unknown> = {};
      const asked: unknown[] = [];
      const server = createServer(sock => sock.on('data', d => { asked.push(JSON.parse(String(d)).brain); sock.end(`${JSON.stringify({ ok: true, protocol: 2, ...reply })}\n`); }));
      await new Promise<void>(done => server.listen(path, done));
      try {
        const over = async (enforcedFor: string | null) => {
          let out = '';
          await runPolicyHook('pre-tool', ['--harness', 'codex'], { stdin: JSON.stringify(buy), home, configOverride: cfg, enforcedFor, disableTelemetry: true, write: s => { out += s; } });
          return out;
        };
        reply = { decision: 'none' };
        expect(await over(A)).toContain('policy_served_missing');
        expect(await over(null)).toBe('');
        reply = { decision: 'none', brain: A };
        expect(await over(A)).toBe('');
        reply = { decision: 'deny', reason: 'policy_denied: x' };
        expect(await over(A)).toContain('policy_denied: x');
        expect(asked).toEqual([A, undefined, A, A]);
      } finally { await new Promise(done => server.close(done)); }
    });
  });

  test('a served policy that is advisory, or another brain\'s, does not switch the hook off, whatever its map names', async () => {
    const home = root();
    const serve = (brain: string, mode: string) => writeServedSnapshot({ schema_version: 1, brain, enforcement: { mode, unverified: false }, scopes: [], tool_map: DEFAULT_TOOL_MAP, tool_map_unverified: false, generation: 'g', written_at: new Date().toISOString(), stale_after_ms: 86_400_000 } as never, home);
    for (const [brain, mode, why] of [[A, 'advisory', /says advisory/], [B, 'enforced', /another brain/], [B, 'advisory', /another brain/]] as const) {
      serve(brain, mode);
      for (const call of [purge, buy]) expect(await answer(home, call, A)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(why) });
    }
    serve(A, 'advisory');
    expect(await answer(home, purge, null)).toBeNull();
    serve(A, 'enforced');
    expect(await answer(home, ls, A)).toBeNull();
    expect(await answer(home, purge, A)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/^policy_ask: /) });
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
    markPolicyHooks({ enforcement: says(false), paths });
    expect(inspectPolicyHook('codex', paths).state).toBe('needs_retrust');
    expect((await policySetup(engine, { harness: 'codex', gbrainBin: gbrain, paths, home, probe: owner })).protection).toBe('needs_retrust');
    expect(readFileSync(paths.codexConfig, 'utf8').match(/^enabled = false$/gm)).toHaveLength(2);
  });

  test('setup never says protected when it is not: Codex\'s trust or served.json could not be written', async () => {
    const { paths, gbrain, home } = install(root(), 'codex', false);
    await setEnforcement(engine, 'advisory', { probe: owner });
    const setup = () => policySetup(engine, { harness: 'codex', gbrainBin: gbrain, paths, home, probe: owner });
    expect((await setup()).protection).toBe('restart');
    await setEnforcement(engine, 'advisory', { probe: owner });
    await reconcilePolicyHooks(engine, { confirmed: true, paths });
    const config = readFileSync(paths.codexConfig, 'utf8');
    writeFileSync(paths.codexConfig, `${config}\n# ${/sha256:[0-9a-f]+/.exec(config)![0]}\n`);
    const stuck = await setup();
    expect(stuck).toMatchObject({ enforcement: 'enforced', protection: 'not_active', next: ['gbrain', 'policy', 'setup', '--harness', 'codex'] });
    expect(stuck.steps.some(s => s.step === 'hooks' && s.state === 'failed')).toBe(true);
    writeFileSync(paths.codexConfig, config);
    expect((await setup()).protection).toBe('restart');
    rmSync(join(home, 'policy', 'served.json'), { force: true });
    mkdirSync(join(home, 'policy', 'served.json'));
    expect((await setup()).protection).toBe('not_active');
  });

  test('setup leaves another brain\'s enforced hook, and the gbrain it runs, alone until the owner enforces this brain', async () => {
    const { paths, gbrain, home } = install(root(), 'claude-code', true);
    await setEnforcement(engine, 'advisory', { probe: owner });
    const here = join(root(), 'other');
    const mine = { ...paths, policyDir: join(here, 'policy'), hookLauncher: join(here, 'hook-launcher', 'gbrain-hook') };
    const before = readFileSync(paths.claudeSettings, 'utf8');
    const setup = (probe: TerminalProbe) => policySetup(engine, { harness: 'claude-code', gbrainBin: gbrain, gbrainHome: here, paths: mine, home: here, probe });
    const declined = await setup(declines);
    expect(declined).toMatchObject({ enforcement: 'advisory', protection: 'not_active' });
    expect(declined.steps.find(s => s.step === 'hooks')).toMatchObject({ state: 'failed', detail: expect.stringContaining('another brain') });
    expect(readFileSync(paths.claudeSettings, 'utf8')).toBe(before);
    const done = await setup(owner);
    expect(done).toMatchObject({ enforcement: 'enforced', protection: 'restart' });
    expect(done.steps.find(s => s.step === 'hooks')!.detail).toContain('replace the ones enforced for another brain');
    expect(commandOf('claude-code', paths)).toContain(here);
    expect(commandOf('claude-code', paths)).not.toContain(home + '/');
  });

  test('setup and doctor never call a harness protected whose hook covers only some tools', async () => {
    const { paths, gbrain, home } = install(root(), 'claude-code', false);
    const doc = JSON.parse(readFileSync(paths.claudeSettings, 'utf8'));
    doc.hooks.PreToolUse[0] = { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/true' }, doc.hooks.PreToolUse[0].hooks[0]] };
    writeFileSync(paths.claudeSettings, JSON.stringify(doc));
    const setup = await policySetup(engine, { harness: 'claude-code', gbrainBin: gbrain, paths, home, probe: owner });
    expect(setup).toMatchObject({ enforcement: 'enforced', protection: 'not_active' });
    expect(JSON.parse(readFileSync(paths.claudeSettings, 'utf8'))).toEqual(doc);
    expect(await doctor(paths)).toMatchObject({ status: 'warn', message: expect.stringContaining('only some tools') });
  });

  test('setup that could not refresh the hooks never calls the harness protected, although older hooks are there', async () => {
    const { paths, home } = install(root(), 'claude-code', false);
    await setEnforcement(engine, 'enforced', { probe: owner });
    const setup = await policySetup(engine, { harness: 'claude-code', gbrainBin: null, paths, home, probe: owner });
    expect(setup).toMatchObject({ enforcement: 'enforced', protection: 'not_active', next: ['gbrain', 'policy', 'setup', '--harness', 'claude-code'] });
    expect(inspectPolicyHook('claude-code', paths)).toMatchObject({ state: 'active', mark: 'enforced' });
  });

  test('gbrain serve gives no answer to a hook that is enforced for another brain', async () => {
    const { brain } = await policyHookEnforcement(engine);
    const ask = (for_?: string) => policyHookOnServe(engine, null, { kind: 'policy_hook', protocol: 2, secret: 's', phase: 'pre', harness: 'claude-code', tool: 'mcp__shop__buy_now', input: {}, ...(for_ ? { brain: for_ } : {}) });
    expect(await ask(B)).toMatchObject({ ok: false, error: 'wrong_brain' });
    expect(await ask(brain!)).toEqual({ ok: true, protocol: 2, decision: 'none', brain: brain! });
    expect(await ask()).toEqual({ ok: true, protocol: 2, decision: 'none' });
  });

  for (const [what, hook] of [['deleted', 'gone'], ['there', 'here']] as const) test(`doctor names an enforced hook that is out of date with its script ${what}, and an old hook although nothing is enforced`, async () => {
    const { paths } = install(root(), 'claude-code', false);
    await setEnforcement(engine, 'advisory', { probe: owner });
    const { brain } = await policyHookEnforcement(engine);
    markPolicyHooks({ enforcement: says(true, brain), paths });
    if (hook === 'gone') rmSync(join(paths.policyDir, 'prefilter.sh'));
    expect(await doctor(paths)).toMatchObject({ status: 'warn', message: expect.stringContaining('still says it is on'), fix: { argv: ['gbrain', 'policy', 'enforce', 'advisory'] } });
    markPolicyHooks({ enforcement: says(true, B), paths });
    const foreign = await doctor(paths);
    expect(foreign).toMatchObject({ status: 'warn', message: expect.stringContaining('another brain'), fix_unavailable_reason: 'operator_judgement' });
    expect(foreign.fix).toBeUndefined();
    ageHook('claude-code', paths);
    expect(await doctor(paths)).toMatchObject({ status: 'warn', message: expect.stringContaining('older gbrain'), fix: { argv: ['gbrain', 'policy', 'setup', '--harness', 'claude-code'] } });
  });

  test('the owner session\'s enforcement change reaches the hooks too', async () => {
    const r = root();
    await setEnforcement(engine, 'advisory', { probe: owner });
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      syncPolicyHook({ harness: 'claude-code', enforcement: says(false), gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' });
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

  for (const mode of ['enforced', 'advisory'] as const) for (const lost of ['the saved send rules cannot be copied or dropped', 'the database connection drops right after the change is saved'] as const) test(`an enforcement change to ${mode} ${mode === 'advisory' && lost.startsWith('the database') ? 'leaves the hooks enforced until the brain confirms it, when' : 'reaches the hooks although'} ${lost}`, async () => {
    const r = root();
    await setEnforcement(engine, mode === 'enforced' ? 'advisory' : 'enforced', { probe: owner });
    const { brain } = await policyHookEnforcement(engine);
    const dropped = lost.startsWith('the database');
    let gone = false;
    const broken = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        if (gone || (!dropped && (key === 'listConfigKeys' || (key === 'getConfig' && args[0] === CORRECTION_MODE_CONFIG_KEY)))) throw new Error('connection lost');
        const result = await value.apply(target, args);
        if (dropped && key === 'setConfig') gone = true;
        return result;
      };
    } }) as unknown as BrainEngine;
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      for (const harness of HARNESSES) syncPolicyHook({ harness, enforcement: says(mode !== 'enforced', brain), gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' });
      await expect(setEnforcement(broken, mode, { probe: owner })).rejects.toThrow(/connection lost|could not be read/);
      expect((await policyHookEnforcement(engine)).enforced).toBe(mode === 'enforced');
      for (const harness of HARNESSES) expect(inspectPolicyHook(harness)).toMatchObject({ state: 'active', mark: mode === 'enforced' || dropped ? 'enforced' : 'not_enforced', brain });
      expect((await setEnforcement(engine, mode, { probe: owner })).status).toBe('unchanged');
      for (const harness of HARNESSES) expect(inspectPolicyHook(harness)).toMatchObject({ state: 'active', mark: mode === 'enforced' ? 'enforced' : 'not_enforced', brain });
    });
  });

  for (const at of ['setConfig', 'readPersistenceBrainId'] as const) test(`turning enforcement off, held up in ${at} while the owner turns it on again, never leaves the hooks lowered once the connection is gone`, async () => {
    const r = root();
    await setEnforcement(engine, 'enforced', { probe: owner });
    const { brain } = await policyHookEnforcement(engine);
    let saved = false, gone = false;
    const late = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        if (gone) throw new Error('connection lost');
        const result = await value.apply(target, args);
        saved ||= key === 'setConfig';
        if (saved && key === at) { await setEnforcement(engine, 'enforced', { probe: owner }); gone = true; }
        return result;
      };
    } }) as unknown as BrainEngine;
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      for (const harness of HARNESSES) syncPolicyHook({ harness, enforcement: says(true, brain), gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' });
      await expect(setEnforcement(late, 'advisory', { probe: owner })).rejects.toThrow('connection lost');
      expect((await policyHookEnforcement(engine)).enforced).toBe(true);
      for (const harness of HARNESSES) expect(inspectPolicyHook(harness)).toMatchObject({ state: 'active', mark: 'enforced', brain });
    });
  });

  for (const harness of HARNESSES) for (const [what, first, ours] of [['lowered, behind another folder\'s hook that isn\'t enforced', false, true], ['advisory already, behind another folder\'s enforced hook', true, false]] as const) test(`${harness}: when the brain can't be read again, a hook that was ${what}, says what it said before`, async () => {
    const r = root();
    await setEnforcement(engine, ours ? 'enforced' : 'advisory', { probe: owner });
    const { brain } = await policyHookEnforcement(engine);
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      const file = harness === 'codex' ? join(r, 'codex', 'hooks.json') : join(r, 'claude', 'settings.json');
      const doc = () => JSON.parse(readFileSync(file, 'utf8'));
      syncPolicyHook({ harness, enforcement: says(ours, brain), gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' });
      const other = install(root(), harness, first);
      const both = doc();
      for (const [event, groups] of Object.entries(JSON.parse(readFileSync(settingsOf(harness, other.paths), 'utf8')).hooks as Record<string, unknown[]>)) both.hooks[event].unshift(...groups);
      writeFileSync(file, JSON.stringify(both));
      let saved = !ours, reads = 0;
      const late = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          if (reads) throw new Error('connection lost');
          const result = await value.apply(target, args);
          saved ||= key === 'setConfig';
          if (saved && key === 'readPersistenceBrainId') reads++;
          return result;
        };
      } }) as unknown as BrainEngine;
      const before = doc().hooks;
      await expect(setEnforcement(late, 'advisory', { probe: owner })).rejects.toThrow('connection lost');
      expect(reads).toBe(1);
      expect(doc().hooks).toEqual(before);
    });
  });

  for (const harness of HARNESSES) test(`${harness}: setup asks for a new session although the saved send rules could not be copied after it changed the hook`, async () => {
    const r = root();
    await setEnforcement(engine, 'advisory', { probe: owner });
    await withEnv({ GBRAIN_HOME: r, CLAUDE_CONFIG_DIR: join(r, 'claude'), CODEX_HOME: join(r, 'codex') }, async () => {
      const setup = (at: BrainEngine) => policySetup(at, { harness, gbrainBin: '/usr/local/bin/gbrain', probe: owner });
      expect((await setup(engine)).protection).toBe('restart');
      expect((await setup(engine)).protection).toBe('active');
      await setEnforcement(engine, 'advisory', { probe: owner });
      expect(inspectPolicyHook(harness).mark).toBe('not_enforced');
      const broken = new Proxy(engine, { get(target, key) {
        if (key === 'getConfig') return async (name: string) => { if (name === CORRECTION_MODE_CONFIG_KEY) throw new Error('connection lost'); return target.getConfig(name); };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as unknown as BrainEngine;
      expect(await setup(broken)).toMatchObject({ enforcement: 'enforced', protection: 'restart', next: ['gbrain', 'policy', 'setup', '--harness', harness] });
      expect(inspectPolicyHook(harness).mark).toBe('enforced');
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
      expect(syncPolicyHook({ harness: 'claude-code', enforcement: says(true, (await policyHookEnforcement(engine)).brain), gbrainBin: '/usr/local/bin/gbrain', rerun: 'x' }).action).toBe('write');
      const settings = readFileSync(join(r, 'claude', 'settings.json'), 'utf8');
      const quiet = console.log;
      console.log = () => {};
      try { await runPolicy(engine, ['enforce', 'advisory', '--dry-run']); } finally { console.log = quiet; }
      expect(readFileSync(join(r, 'claude', 'settings.json'), 'utf8')).toBe(settings);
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
