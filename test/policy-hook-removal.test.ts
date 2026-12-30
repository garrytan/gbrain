/**
 * Removing gbrain from Claude Code or Codex takes its agent-policy hooks out too (#13626): with
 * `gbrain setup <harness> --remove` and `gbrain bootstrap uninstall`, only this gbrain folder's hooks,
 * and never while the brain enforces the owner's policy or another connection still uses it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runBootstrap } from '../src/commands/bootstrap.ts';
import { writeServedSnapshot } from '../src/core/policy/served.ts';
import { DEFAULT_TOOL_MAP } from '../src/core/policy/tool-map.ts';
import { codexHookTrustHash } from '../src/core/bootstrap/codex-hooks.ts';
import { inspectPolicyHook, removePolicyHook, syncPolicyHook, type PolicyHookHarness } from '../src/core/setup/policy-hook.ts';
import { createSetupFixture, setup, type Box } from './helpers/setup-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { box, cleanup } = createSetupFixture();
const roots: string[] = [];
afterAll(() => { cleanup(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const HARNESSES = ['claude-code', 'codex'] as const;
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const pathsAt = (home: string, gbrainHome: string) => ({
  claudeSettings: join(home, '.claude', 'settings.json'), codexHooks: join(home, '.codex', 'hooks.json'), codexConfig: join(home, '.codex', 'config.toml'),
  hookLauncher: join(gbrainHome, 'hook-launcher', 'gbrain-hook'), policyDir: join(gbrainHome, 'policy'),
});
const pathsOf = (b: Box, folder = join(b.gbrainHome, '.gbrain')) => pathsAt(b.home, folder);
const fileOf = (h: PolicyHookHarness, p: ReturnType<typeof pathsAt>) => h === 'codex' ? p.codexHooks : p.claudeSettings;
function install(h: PolicyHookHarness, p: ReturnType<typeof pathsAt>): void {
  mkdirSync(dirname(fileOf(h, p)), { recursive: true });
  expect(syncPolicyHook({ harness: h, gbrainBin: '/usr/local/bin/gbrain', paths: p, rerun: 'x' }).action).toBe('write');
}
const served = (home: string, mode: 'enforced' | 'advisory') => writeServedSnapshot({
  schema_version: 1, brain: null, generation: 'g', written_at: new Date().toISOString(), stale_after_ms: 86_400_000,
  enforcement: { mode, unverified: false }, scopes: [], tool_map: [...DEFAULT_TOOL_MAP], tool_map_unverified: false,
}, home);
/** The user's own hook and another gbrain folder's, one before and one after this folder's hook. */
function surround(h: PolicyHookHarness, b: Box): void {
  const mine = { hooks: [{ type: 'command', command: 'my-own-check' }] };
  const file = fileOf(h, pathsOf(b));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [mine] } }));
  install(h, pathsOf(b));
}

describe.each([...HARNESSES])('gbrain setup %s --remove', (harness) => {
  test('takes out this folder\'s policy hooks, with or without a setup receipt, and nothing of the user\'s', async () => {
    const b = box();
    surround(harness, b);
    const file = fileOf(harness, pathsOf(b));
    const before = readFileSync(file, 'utf8');

    const dry = await setup(b, [harness, '--remove', '--dry-run', '--json']);
    expect(dry.doc.steps).toEqual([expect.objectContaining({ step: 'policy', action: 'remove' })]);
    expect(readFileSync(file, 'utf8')).toBe(before);

    const r = await setup(b, [harness, '--remove']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stdout).toContain('policy hooks');
    expect(read(file).hooks).toEqual({ PreToolUse: [{ hooks: [{ type: 'command', command: 'my-own-check' }] }] });
    if (harness === 'codex') expect(readFileSync(pathsOf(b).codexConfig, 'utf8')).not.toContain('trusted_hash');

    const again = await setup(b, [harness, '--remove', '--json']);
    expect(again.doc.steps).toEqual([]);
  }, 60_000);

  test('keeps them while the brain enforces the policy, and names the owner\'s way out', async () => {
    const b = box();
    install(harness, pathsOf(b));
    served(join(b.gbrainHome, '.gbrain'), 'enforced');
    const kept = await setup(b, [harness, '--remove', '--json']);
    expect(kept.exitCode).toBe(0);
    expect(kept.doc.steps).toEqual([expect.objectContaining({ step: 'policy', action: 'keep', detail: expect.stringContaining('gbrain policy enforce advisory') })]);
    expect(inspectPolicyHook(harness, pathsOf(b)).state).toBe('active');

    served(join(b.gbrainHome, '.gbrain'), 'advisory');
    await setup(b, [harness, '--remove']);
    expect(inspectPolicyHook(harness, pathsOf(b)).state).toBe('missing');
  }, 60_000);

  test('keeps them while another connection of the harness uses the same brain', async () => {
    const b = box();
    install(harness, pathsOf(b));
    const dir = harness === 'codex' ? join(b.home, '.codex') : b.home;
    writeFileSync(join(dir, `.gbrain-connection-${harness}-work.json`), JSON.stringify({ setup_receipt_version: 1, connection: 'local-stdio', harness, name: 'work', status: 'installed', gbrain_home: join(b.gbrainHome, '.gbrain') }));
    const r = await setup(b, [harness, '--remove', '--json']);
    expect(r.doc.steps).toEqual([expect.objectContaining({ action: 'keep', detail: expect.stringContaining("'work'") })]);
    expect(inspectPolicyHook(harness, pathsOf(b)).state).toBe('active');
  }, 60_000);
});

test('another gbrain folder\'s hook stays, and so does a user hook that shares the group', () => {
  for (const harness of HARNESSES) {
    const b = box();
    const [mine, theirs] = [pathsOf(b), pathsOf(b, join(b.root, "bob's brain", '.gbrain'))];
    install(harness, theirs);
    expect(removePolicyHook({ harness, paths: mine }).action).toBe('skip');
    expect(inspectPolicyHook(harness, theirs).state).toBe('active');

    const doc = read(fileOf(harness, theirs));
    doc.hooks.PreToolUse[0].hooks.push({ type: 'command', command: 'my-own-check' });
    writeFileSync(fileOf(harness, theirs), JSON.stringify(doc));
    expect(removePolicyHook({ harness, paths: theirs }).action).toBe('remove');
    expect(read(fileOf(harness, theirs)).hooks).toEqual({ PreToolUse: [{ hooks: [{ type: 'command', command: 'my-own-check' }] }] });
  }
});

test('the trust Codex keeps for a user hook that stands before gbrain\'s in one group stays', () => {
  const paths = pathsOf(box());
  install('codex', paths);
  const doc = read(paths.codexHooks);
  doc.hooks.PreToolUse[0].hooks.unshift({ type: 'command', command: 'my-own-check' });
  writeFileSync(paths.codexHooks, JSON.stringify(doc));
  const trust = `[hooks.state."${paths.codexHooks}:pre_tool_use:0:0"]\ntrusted_hash = "${codexHookTrustHash('pre_tool_use', 'my-own-check', 600)}"\n`;
  writeFileSync(paths.codexConfig, trust);
  expect(removePolicyHook({ harness: 'codex', paths }).action).toBe('remove');
  expect(readFileSync(paths.codexConfig, 'utf8')).toBe(trust);
});

test('gbrain bootstrap uninstall takes the hooks of its brain out of both harnesses', async () => {
  const r = mkdtempSync(join(tmpdir(), 'gbrain-policy-out-'));
  roots.push(r);
  const ws = join(r, 'ws');
  const home = join(ws, '.gbrain');
  mkdirSync(join(home, 'bootstrap'), { recursive: true });
  mkdirSync(join(home, 'brain.pglite'), { recursive: true });
  writeFileSync(join(home, 'config.json'), '{"engine":"pglite"}');
  writeFileSync(join(home, 'brain.pglite', 'PG_VERSION'), '16');
  const receipt = { receipt_version: 1, workspace_dir: ws, source_id: 'workspace', agent_name: 'Example', created_at: new Date().toISOString(), created_by: 'test', brain_created_by_bootstrap: true, created_paths: [], registrations: [] };
  const paths = pathsAt(r, home);
  const uninstall = async (...more: string[]) => {
    writeFileSync(join(home, 'bootstrap', 'receipt.json'), JSON.stringify(receipt));
    const said: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
    try {
      const code = await withEnv({ HOME: r, GBRAIN_HOME: undefined, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: join(r, '.codex') }, () => runBootstrap(['uninstall', '--workspace', ws, '--yes', '--home', home, ...more]));
      expect(code, said.join('\n')).toBe(0);
    } finally { console.log = log; console.error = error; }
    return said.join('\n');
  };

  for (const h of HARNESSES) install(h, paths);
  served(home, 'enforced');
  expect(await uninstall()).toContain('gbrain policy enforce advisory');
  for (const h of HARNESSES) expect(inspectPolicyHook(h, paths).state).toBe('active');

  mkdirSync(join(home, 'bootstrap'), { recursive: true });
  await uninstall('--delete-brain');
  expect(existsSync(join(home, 'brain.pglite'))).toBe(false);
  for (const h of HARNESSES) expect(inspectPolicyHook(h, paths).state).toBe('missing');
}, 60_000);
