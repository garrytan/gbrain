/**
 * Taking gbrain's policy hooks out with `gbrain setup <harness> --remove` and `gbrain bootstrap uninstall` (#13626).
 *
 * 1. Protects: a hook that may be enforcing the owner's policy goes only after the owner typed the code, never on `--yes`
 *    and never from an agent session; the user's own hooks, another gbrain folder's hook and Codex's trust in them stay.
 * 2. Fails when: an enforced or unmarked hook is removed without the code, bootstrap uninstall tears anything down before
 *    it asked, or a hook of the user's stops being trusted because gbrain's entry above it is gone.
 * 3. Real seams: the settings files and Codex's config.toml as the installer writes them; the setup command itself run as
 *    a process with no terminal; runBootstrap with a real receipt.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { codexHookTrustHash } from '../src/core/bootstrap/codex-hooks.ts';
import { readCodexTomlTable } from '../src/core/bootstrap/codex-toml.ts';
import type { TerminalProbe } from '../src/core/policy/authority.ts';
import { DEFAULT_TOOL_MAP } from '../src/core/policy/tool-map.ts';
import { writeServedSnapshot } from '../src/core/policy/served.ts';
import { policyHookRemoval, uninstallPolicyHooks } from '../src/core/setup/policy-hook-removal.ts';
import { inspectPolicyHook, removePolicyHook, syncPolicyHook, type PolicyHookHarness, type PolicyHookPaths } from '../src/core/setup/policy-hook.ts';
import { permsEnforced } from './helpers/fs-perms.ts';
import { createSetupFixture, setup, type Box } from './helpers/setup-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { box, cleanup } = createSetupFixture();
const roots: string[] = [];
afterAll(() => { cleanup(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const root = () => { const r = mkdtempSync(join(tmpdir(), 'gbrain-policy-out-')); roots.push(r); return r; };

const HARNESSES = ['claude-code', 'codex'] as const;
const A = 'a'.repeat(16);
const ARGV = ['gbrain', 'setup', 'codex', '--remove'];
interface Install { home: string; paths: Required<PolicyHookPaths> }
const at = (r: string, folder = 'gbrain'): Install => {
  const home = join(r, folder);
  return { home, paths: { claudeSettings: join(r, 'claude', 'settings.json'), codexHooks: join(r, 'codex', 'hooks.json'), codexConfig: join(r, 'codex', 'config.toml'), hookLauncher: join(home, 'hook-launcher', 'gbrain-hook'), policyDir: join(home, 'policy') } };
};
function install(i: Install, harness: PolicyHookHarness, enforced: boolean): void {
  expect(syncPolicyHook({ harness, enforcement: { enforced, proven: true, brain: A }, gbrainBin: '/usr/local/bin/gbrain', paths: i.paths, rerun: 'x' }).action).toBe('write');
}
const fileOf = (harness: PolicyHookHarness, p: Required<PolicyHookPaths>) => harness === 'codex' ? p.codexHooks : p.claudeSettings;
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
/** The hook an older gbrain wrote: no mark, no guard. */
function age(harness: PolicyHookHarness, p: Required<PolicyHookPaths>): void {
  const doc = read(fileOf(harness, p));
  for (const event of ['PreToolUse', 'PostToolUse']) { const h = doc.hooks[event][0].hooks[0]; h.command = 'env GBRAIN_HOOK_LANE=policy ' + h.command.split(' env GBRAIN_HOOK_LANE=policy ')[1]; }
  writeFileSync(fileOf(harness, p), JSON.stringify(doc));
}
const DAYS_AGO = (n: number) => new Date(Date.now() - n * 86_400_000);
const served = (home: string, mode: 'enforced' | 'advisory', written = new Date()) => writeServedSnapshot({ schema_version: 1, generation: 'g', written_at: written.toISOString(), stale_after_ms: 86_400_000, brain_ref: A, enforcement: { mode, digest: null }, tool_map: DEFAULT_TOOL_MAP, scopes: [] } as never, home);

/** The owner at a terminal, typing the code the prompt shows (or `types`). */
function owner(types?: string): TerminalProbe & { asked: string[] } {
  const asked: string[] = [];
  return { asked, env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async (p) => { asked.push(p); return types ?? /Type (\w+)/.exec(p)![1]!; } };
}
const agent: TerminalProbe = { env: { CLAUDECODE: '1' }, stdinIsTTY: true, stderrIsTTY: true };
const nobody: TerminalProbe = { env: {}, stdinIsTTY: false, stderrIsTTY: false };
const remove = async (i: Install, harness: PolicyHookHarness, probe: TerminalProbe, more: { dryRun?: boolean } = {}) =>
  (await policyHookRemoval({ harnesses: [harness], home: i.home, argv: ARGV, paths: i.paths, probe, ...more })).apply()[0]!;

for (const harness of HARNESSES) describe(`${harness}: whose word it takes`, () => {
  test('enforced: only the code the owner types takes the hooks out', async () => {
    const i = at(root());
    install(i, harness, true);
    const before = readFileSync(fileOf(harness, i.paths), 'utf8');
    for (const [probe, reason] of [[agent, 'agent_marker'], [nobody, 'no_terminal'], [owner('nope'), 'declined']] as const) {
      const e = await remove(i, harness, probe).then(() => null, (x) => x);
      expect(e).toMatchObject({ code: 'policy_confirm_required', reason, fix: { argv: ARGV, actor: 'user' } });
      expect(e.fix.user_message).toContain(ARGV.join(' '));
      expect(e.fix.user_message).not.toContain('/admin/api');
      expect(readFileSync(fileOf(harness, i.paths), 'utf8')).toBe(before);
    }
    const yes = owner();
    expect(await remove(i, harness, yes)).toMatchObject({ action: 'remove', owner_code: true, restart: true });
    expect(yes.asked).toHaveLength(1);
    expect(inspectPolicyHook(harness, i.paths).state).toBe('missing');
    if (harness === 'codex') expect(readCodexTomlTable(i.paths.codexConfig, ['hooks', 'state']) ?? {}).toEqual({});
  });

  test('never enforced: they go without a question, from an agent session too', async () => {
    const i = at(root());
    install(i, harness, false);
    served(i.home, 'advisory', DAYS_AGO(3));
    expect(await remove(i, harness, agent)).toMatchObject({ action: 'remove', owner_code: false });
    expect(inspectPolicyHook(harness, i.paths).state).toBe('missing');
  });

  test('a hook that does not say, a brain that says enforced and an unreadable copy of the policy all need the code', async () => {
    const old = at(root()), brain = at(root()), broken = at(root());
    install(old, harness, false); age(harness, old.paths);
    install(brain, harness, false); served(brain.home, 'enforced', DAYS_AGO(3));
    install(broken, harness, false); writeFileSync(join(broken.paths.policyDir, 'served.json'), '{', { mode: 0o600 });
    for (const i of [old, brain, broken]) {
      await expect(remove(i, harness, agent)).rejects.toMatchObject({ code: 'policy_confirm_required' });
      expect(await remove(i, harness, owner())).toMatchObject({ action: 'remove', owner_code: true });
    }
  });

  test('a policy folder nobody can look into, or a tool map that says enforced beside an old or missing snapshot, needs the code', async () => {
    const shut = at(root()), old = at(root()), gone = at(root());
    for (const i of [shut, old, gone]) { install(i, harness, false); served(i.home, 'enforced'); }
    served(old.home, 'advisory', DAYS_AGO(3));
    rmSync(join(gone.paths.policyDir, 'served.json'));
    for (const i of [old, gone]) writeFileSync(join(i.paths.policyDir, 'prefilter.tsv'), `#enforced-for\t${A}\nBash\tgbrain\n`);
    if (permsEnforced()) {
      chmodSync(shut.paths.policyDir, 0o000);
      try { await expect(remove(shut, harness, agent)).rejects.toMatchObject({ code: 'policy_confirm_required' }); } finally { chmodSync(shut.paths.policyDir, 0o700); }
    }
    for (const i of [old, gone]) await expect(remove(i, harness, agent)).rejects.toMatchObject({ code: 'policy_confirm_required' });
    for (const i of [shut, old, gone]) expect(inspectPolicyHook(harness, i.paths).state).toBe('active');
    for (const file of ['served.json', 'prefilter.tsv']) {
      const linked = at(root());
      install(linked, harness, false);
      symlinkSync(join(linked.home, 'not-there', file), join(linked.paths.policyDir, file));
      await expect(remove(linked, harness, agent)).rejects.toMatchObject({ code: 'policy_confirm_required' });
    }
    const deleted = at(root());
    install(deleted, harness, false);
    rmSync(deleted.home, { recursive: true });
    expect(await remove(deleted, harness, agent)).toMatchObject({ action: 'remove', owner_code: false });
  });

  test('a connection set up while the owner types keeps the hooks', async () => {
    const i = at(root());
    install(i, harness, true);
    const dir = dirname(fileOf(harness, i.paths));
    const receipt = (name: string) => join(dir, `.gbrain-connection-${harness}-${name}.json`);
    const probe: TerminalProbe = { ...owner(), readAnswer: async (p) => {
      writeFileSync(receipt('gbrain-b'), JSON.stringify({ connection: 'local-stdio', setup_receipt_version: 2, status: 'installed', harness, name: 'gbrain-b', gbrain_home: i.home }));
      return /Type (\w+)/.exec(p)![1]!;
    } };
    await withEnv({ CLAUDE_CONFIG_DIR: dirname(i.paths.claudeSettings), CODEX_HOME: dirname(i.paths.codexHooks) }, async () => {
      const plan = await policyHookRemoval({ harnesses: [harness], home: i.home, argv: ARGV, paths: i.paths, probe, receiptPath: receipt('gbrain') });
      expect(plan.apply()[0]).toMatchObject({ action: 'keep', detail: expect.stringContaining("'gbrain-b' still uses") });
    });
    expect(inspectPolicyHook(harness, i.paths).state).toBe('active');
  });

  test('--dry-run says what would go and that it asks, and changes nothing', async () => {
    const i = at(root());
    install(i, harness, true);
    const before = readFileSync(fileOf(harness, i.paths), 'utf8');
    const row = await remove(i, harness, agent, { dryRun: true });
    expect(row).toMatchObject({ action: 'would_remove', owner_code: true });
    expect(row.detail).toContain('after you type a code');
    expect(readFileSync(fileOf(harness, i.paths), 'utf8')).toBe(before);
  });

  test('another gbrain folder\'s hook stays and is named', async () => {
    const r = root();
    const ours = at(r);
    install(at(r, 'other'), harness, true);
    const before = readFileSync(fileOf(harness, ours.paths), 'utf8');
    const row = await remove(ours, harness, agent);
    expect(row).toMatchObject({ action: 'skip' });
    expect(row.detail).toContain('belongs to another gbrain folder and stays');
    expect(readFileSync(fileOf(harness, ours.paths), 'utf8')).toBe(before);
  });

  test('enforcement turned on, or a hook changed, between the look and the removal stops it', async () => {
    const i = at(root()), j = at(root());
    for (const x of [i, j]) install(x, harness, false);
    const first = await policyHookRemoval({ harnesses: [harness], home: i.home, argv: ARGV, paths: i.paths, probe: agent });
    served(i.home, 'enforced');
    expect(first.apply()[0]).toMatchObject({ action: 'failed', detail: expect.stringContaining('enforced in the meantime') });
    const second = await policyHookRemoval({ harnesses: [harness], home: j.home, argv: ARGV, paths: j.paths, probe: agent });
    install(j, harness, true);
    expect(second.apply()[0]).toMatchObject({ action: 'failed', detail: expect.stringContaining('changed in the meantime') });
    for (const x of [i, j]) expect(inspectPolicyHook(harness, x.paths).state).toBe('active');
  });

  test('a file that names this folder\'s hook but does not parse stops it before anything; one without our hook does not', async () => {
    const i = at(root());
    install(i, harness, false);
    const text = readFileSync(fileOf(harness, i.paths), 'utf8');
    writeFileSync(fileOf(harness, i.paths), `${text},`);
    await expect(uninstallPolicyHooks(i.home, [], { paths: i.paths, probe: agent })).rejects.toThrow('does not parse');
    writeFileSync(fileOf(harness, i.paths), '{ broken');
    expect((await uninstallPolicyHooks(i.home, [], { paths: i.paths, probe: agent }))()).toBe(0);
  });
});

test('Codex keeps trusting the user\'s own hooks when gbrain\'s entry above them in a shared group goes', () => {
  const p = at(root()).paths;
  install({ home: '', paths: p }, 'codex', false);
  const key = (g: number, h = 0) => `${p.codexHooks}:pre_tool_use:${g}:${h}`;
  const hash = (command: string) => codexHookTrustHash('pre_tool_use', command, 5);
  const mine = (command: string) => ({ type: 'command', command, timeout: 5 });
  const doc = read(p.codexHooks);
  doc.hooks.PreToolUse[0].hooks.push(mine('echo shares'));
  doc.hooks.PreToolUse.push({ hooks: [mine('echo one'), mine('echo two')] }, { matcher: 'Bash', hooks: [mine('echo off')] });
  writeFileSync(p.codexHooks, JSON.stringify(doc));
  writeFileSync(p.codexConfig, `${readFileSync(p.codexConfig, 'utf8')}
[hooks.state."${key(0, 1)}"]
trusted_hash = "${hash('echo shares')}"

[hooks.state."${key(1, 1)}"]
trusted_hash = "${hash('echo two')}"

[hooks.state."${key(2)}"]
enabled = false
`);
  expect(removePolicyHook({ harness: 'codex', paths: p }).action).toBe('remove');
  expect(read(p.codexHooks).hooks).toEqual({ PreToolUse: [{ hooks: [mine('echo shares')] }, { hooks: [mine('echo one'), mine('echo two')] }, { matcher: 'Bash', hooks: [mine('echo off')] }] });
  expect(readCodexTomlTable(p.codexConfig, ['hooks', 'state'])).toEqual({ [key(0, 0)]: { trusted_hash: hash('echo shares') }, [key(1, 1)]: { trusted_hash: hash('echo two') }, [key(2)]: { enabled: false } });
});

test('Codex: groups after gbrain\'s own group move up with their trust, comments and all; a trust that cannot move keeps every hook', () => {
  for (const movable of [true, false]) {
    const p = at(root()).paths;
    install({ home: '', paths: p }, 'codex', false);
    const key = (g: number) => `${p.codexHooks}:pre_tool_use:${g}:0`;
    const doc = read(p.codexHooks);
    doc.hooks.PreToolUse.push(...['echo a', 'echo b', 'echo c'].map(command => ({ hooks: [{ type: 'command', command }] })));
    writeFileSync(p.codexHooks, JSON.stringify(doc));
    writeFileSync(p.codexConfig, `${readFileSync(p.codexConfig, 'utf8')}
[hooks.state."${key(1)}"] # first
trusted_hash = "sha256:a"

[hooks.state."${key(2)}"]
trusted_hash = "sha256:b" # second

[hooks.state."${key(3)}"]
enabled = false
${movable ? '' : `# see ${key(2)}\n`}`);
    const before = [readFileSync(p.codexHooks, 'utf8'), readFileSync(p.codexConfig, 'utf8')];
    const done = removePolicyHook({ harness: 'codex', paths: p });
    if (!movable) {
      expect(done).toMatchObject({ failed: true, detail: expect.stringContaining('could not be kept with those hooks') });
      expect([readFileSync(p.codexHooks, 'utf8'), readFileSync(p.codexConfig, 'utf8')]).toEqual(before);
      continue;
    }
    expect(done.action).toBe('remove');
    expect(readCodexTomlTable(p.codexConfig, ['hooks', 'state'])).toEqual({ [key(0)]: { trusted_hash: 'sha256:a' }, [key(1)]: { trusted_hash: 'sha256:b' }, [key(2)]: { enabled: false } });
    expect(readFileSync(p.codexConfig, 'utf8')).toContain('# first');
    expect(readFileSync(p.codexConfig, 'utf8')).toContain('# second');
  }
});

/** Codex files with gbrain's pre hook first and one hook of the user's after it. */
function withUserHook(state: (keys: { ours: string; theirs: string }, hashes: { ours: string; theirs: string }) => string) {
  const p = at(root()).paths;
  install({ home: '', paths: p }, 'codex', false);
  const doc = read(p.codexHooks);
  const mine = { type: 'command', command: 'echo mine', timeout: 5 };
  doc.hooks.PreToolUse.push({ hooks: [mine] });
  writeFileSync(p.codexHooks, JSON.stringify(doc));
  const key = (g: number) => `${p.codexHooks}:pre_tool_use:${g}:0`;
  const hash = (command: string) => codexHookTrustHash('pre_tool_use', command, 5);
  writeFileSync(p.codexConfig, state({ ours: key(0), theirs: key(1) }, { ours: hash(doc.hooks.PreToolUse[0].hooks[0].command), theirs: hash('echo mine') }));
  const files = () => [readFileSync(p.codexHooks, 'utf8'), readFileSync(p.codexConfig, 'utf8')];
  return { p, key, files, hash: hash('echo mine'), remove: () => removePolicyHook({ harness: 'codex', paths: p }), states: () => readCodexTomlTable(p.codexConfig, ['hooks', 'state']) as Record<string, unknown> };
}

test('Codex: the user swapped the groups by hand, so their own entry stands in gbrain\'s place: it stays, with its setting and comment', () => {
  const fx = withUserHook((k, h) => `[hooks.state."${k.ours}"]\n# user notes\ntrusted_hash = "${h.theirs}"\nenabled = false\n\n[hooks.state."${k.theirs}"]\ntrusted_hash = "${h.ours}"\n`);
  expect(fx.remove().action).toBe('remove');
  expect(fx.states()).toEqual({ [fx.key(0)]: { trusted_hash: fx.hash, enabled: false } });
  expect(fx.files()[1]).toContain('# user notes');
});

test('Codex: an entry nobody can place, or one that would end up on the user\'s hook, stops the removal with both files as they were', () => {
  for (const state of [
    (k: { ours: string; theirs: string }) => `[hooks.state."${k.ours}"]\ntrusted_hash = "sha256:unknown"\n`,
    (k: { ours: string; theirs: string }) => `[hooks.state."${k.ours}"]\nenabled = false\n`,
    (k: { ours: string; theirs: string }, h: { ours: string; theirs: string }) => `[hooks.state."${k.ours}"]\ntrusted_hash = "${h.theirs}"\n\n[hooks.state."${k.theirs}"]\ntrusted_hash = "sha256:other"\n`,
    (k: { ours: string; theirs: string }, h: { ours: string; theirs: string }) => `hooks.state."${k.ours}" = { trusted_hash = "${h.ours}", enabled = false }\n`,
  ]) {
    const fx = withUserHook(state);
    const before = fx.files();
    expect(fx.remove()).toMatchObject({ failed: true, detail: expect.stringContaining('could not be kept with those hooks') });
    expect(fx.files()).toEqual(before);
  }
});

/** The policy hook in a setup box, where the setup command itself will look for it. */
const inBox = (b: Box): Install => ({ home: join(b.gbrainHome, '.gbrain'), paths: { claudeSettings: join(b.home, '.claude', 'settings.json'), codexHooks: join(b.home, '.codex', 'hooks.json'), codexConfig: join(b.home, '.codex', 'config.toml'), hookLauncher: join(b.gbrainHome, '.gbrain', 'hook-launcher', 'gbrain-hook'), policyDir: join(b.gbrainHome, '.gbrain', 'policy') } });

for (const harness of HARNESSES) test(`gbrain setup ${harness} --remove: takes the hooks out without a receipt, and leaves enforced ones with exit 1 and the command`, async () => {
  const b = box();
  const i = inBox(b);
  install(i, harness, false);
  const gone = await setup(b, [harness, '--remove', '--json']);
  expect(gone.exitCode, gone.stderr).toBe(0);
  expect(gone.doc.policy_hooks).toMatchObject({ failed: false, hooks: { action: 'remove', owner_code: false } });
  expect(inspectPolicyHook(harness, i.paths).state).toBe('missing');

  const installed = await setup(b, [harness, '--json']);
  expect(installed.exitCode, installed.stderr).toBe(0);
  install(i, harness, true);
  const kept = await setup(b, [harness, '--remove', '--json']);
  expect(kept.exitCode).toBe(1);
  expect(kept.doc.steps.some((s: { action: string }) => s.action === 'remove')).toBe(true);
  expect(kept.doc.policy_hooks).toMatchObject({ failed: true, refusal: { code: 'policy_confirm_required' } });
  expect(kept.stderr).toContain(`gbrain setup ${harness} --remove`);
  expect(inspectPolicyHook(harness, i.paths).state).toBe('active');
}, 120_000);

test('gbrain setup --remove of one of two connections keeps the hooks the other one still uses', async () => {
  const b = box();
  const i = inBox(b);
  for (const name of ['gbrain', 'gbrain-b']) expect((await setup(b, ['codex', '--no-hooks', '--name', name, '--json'])).exitCode).toBe(0);
  install(i, 'codex', false);
  const one = await setup(b, ['codex', '--remove', '--name', 'gbrain-b', '--json']);
  expect(one.exitCode, one.stderr).toBe(0);
  expect(one.doc.policy_hooks.hooks).toMatchObject({ action: 'keep', detail: expect.stringContaining("'gbrain' still uses") });
  expect(inspectPolicyHook('codex', i.paths).state).toBe('active');
  expect((await setup(b, ['codex', '--remove', '--json'])).doc.policy_hooks.hooks.action).toBe('remove');
  expect(inspectPolicyHook('codex', i.paths).state).toBe('missing');
}, 120_000);

test('the command the owner is told to run keeps a path with a space in one piece', async () => {
  const i = at(root());
  install(i, 'codex', true);
  const e = await uninstallPolicyHooks(i.home, ['--workspace', '/srv/My Workspace'], { paths: i.paths, probe: agent }).then(() => null, (x) => x);
  expect(e.fix.user_message).toContain("gbrain bootstrap uninstall --workspace '/srv/My Workspace' —");
  expect(e.fix.argv).toEqual(['gbrain', 'bootstrap', 'uninstall', '--workspace', '/srv/My Workspace']);
});

test('gbrain bootstrap uninstall --yes: an enforced hook stops it before any teardown; otherwise the hooks go with the rest', async () => {
  const r = root();
  const ws = join(r, 'ws');
  const i: Install = { home: join(ws, '.gbrain'), paths: { ...at(r).paths, hookLauncher: join(ws, '.gbrain', 'hook-launcher', 'gbrain-hook'), policyDir: join(ws, '.gbrain', 'policy') } };
  mkdirSync(join(i.home, 'bootstrap'), { recursive: true });
  mkdirSync(join(i.home, 'brain.pglite'), { recursive: true });
  writeFileSync(join(i.home, 'config.json'), '{"engine":"pglite"}');
  writeFileSync(join(i.home, 'brain.pglite', 'PG_VERSION'), '16');
  const receipt = join(i.home, 'bootstrap', 'receipt.json');
  writeFileSync(receipt, JSON.stringify({ receipt_version: 1, workspace_dir: ws, source_id: 'workspace', agent_name: 'Example', created_at: new Date().toISOString(), created_by: 'test', brain_created_by_bootstrap: false, created_paths: [], registrations: [] }));
  const uninstall = async () => {
    const said: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
    try { return { code: await withEnv({ HOME: r, GBRAIN_HOME: undefined, CLAUDE_CONFIG_DIR: dirname(i.paths.claudeSettings), CODEX_HOME: dirname(i.paths.codexHooks), CLAUDECODE: '1' }, () => runBootstrap(['uninstall', '--workspace', ws, '--yes', '--home', i.home])), said: said.join('\n') }; }
    finally { console.log = log; console.error = error; }
  };
  for (const harness of HARNESSES) install(i, harness, harness === 'codex');
  const refused = await uninstall();
  expect(refused.code).not.toBe(0);
  expect(refused.said).toContain(`gbrain bootstrap uninstall --workspace ${ws} --yes --home ${i.home}`);
  expect(existsSync(receipt)).toBe(true);
  for (const harness of HARNESSES) expect(inspectPolicyHook(harness, i.paths).state).toBe('active');

  expect(removePolicyHook({ harness: 'codex', paths: i.paths }).action).toBe('remove');
  install(i, 'codex', false);
  const done = await uninstall();
  expect(done.code, done.said).toBe(0);
  expect(existsSync(receipt)).toBe(false);
  for (const harness of HARNESSES) expect(inspectPolicyHook(harness, i.paths).state).toBe('missing');
  expect(done.said).toContain('Start a new codex session');
}, 60_000);
